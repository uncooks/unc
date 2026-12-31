import { test, expect, type Locator, type Page, type Request } from "@playwright/test";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { openAccountSettings, revealRowControl } from "./helpers/sidebar";
import { readClientCacheStore } from "./helpers/client-db";
import { taskPageDetailPaths } from "../src/lib/task-page-slices";
import { createE2eMcpClient } from "./helpers/mcp";
import { installUserSocketController } from "./helpers/ws-reconnect";
import { unroute } from "./helpers/routes";

/**
 * Regression coverage for two left-sidebar surfaces:
 * the global ⌘K search (`AppSidebarLeft`'s `sidebar-global-search-trigger`
 * opens a centred `SearchPalette` backed by `search.everything`) and the
 * project archive view. Assertions tolerate delayed rendering under load.
 */
function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

/**
 * Opens the global ⌘K search palette from the sidebar rail's always-visible
 * search trigger and waits for the palette's input to be focusable. The palette
 * is a centred Dialog (`search-palette`) that mounts on trigger click; its input
 * is `search-palette-input`. Returns the input locator for the caller to fill.
 */
async function openSearchPalette(page: Page, timeout: number) {
  await page.getByTestId("sidebar-global-search-trigger").click();
  const input = page.getByTestId("search-palette-input");
  await expect(input).toBeVisible({ timeout });
  return input;
}

/** Whether `inner` lies wholly within the visible box of the scroll region `outer`. */
async function isWithinScrollport(outer: Locator, inner: Locator): Promise<boolean> {
  const [o, i] = await Promise.all([outer.boundingBox(), inner.boundingBox()]);
  if (!o || !i) return false;
  return i.y >= o.y - 1 && i.y + i.height <= o.y + o.height + 1;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

test.describe("Sidebar global search + N-done collapse", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  // Load-tolerant window for browser-rendered assertions: the
  // single pglite worker shares the box with a freshly-built prod server, so
  // debounce-gated / query-gated UI can take seconds to settle under load.
  const UI_TIMEOUT = 20_000;

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectAId = "";
  let projectASlug = "";
  let projectBId = "";
  let taskAId = "";
  let taskANumber = "";
  let taskBId = "";
  let sharedTerm = "";
  let doneTaskId = "";
  let doneTaskTitle = "";
  let doneTaskNumber = "";
  let mentionTaskId = "";
  let relatedChildId = "";
  let relatedChildTitle = "";
  // Every title exceeds 120 characters and wraps. Two wide unbroken tokens
  // make the tooltip taller than the short viewport across runner fonts.
  const longChain = {
    root: { id: "", title: "" },
    ancestor: { id: "", title: "" },
    parent: { id: "", title: "" },
    child: { id: "", title: "" },
  };
  let documentSearchTerm = "";
  let scrollProjectId = "";
  let hoverParentId = "";
  let hoverChildId = "";
  let hoverUnrelatedId = "";
  let hoverFillerId = "";
  let roleTerm = "";
  let layoutRoleId = "";
  let taskADocuments: Awaited<ReturnType<typeof client.document.list.query>>["items"] = [];

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-sbsearch-${unique}@example.com`,
      password: "password12345",
      handle: `pwsbsearch-${unique}`,
      organizationHandle: `sbsearch-e2e-org-${unique}`,
    });
  });

  async function createProjectWithWorkflow(
    slugPrefix: string,
  ): Promise<{ projectId: string; slug: string; workflowId: string; coordinatorRoleId: string }> {
    const unique = uniqueSuffix();
    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `${slugPrefix}-${unique}`,
      repo: {
        repoUrl: "https://github.com/torvalds/linux",
        defaultBranch: "master",
        gitProvider: "github",
        forgeRepoId: "1",
        gitToken: "test-placeholder-token",
      },
    });

    const coordinator = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator-E2E",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default-E2E",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    return {
      projectId: project.id,
      slug: project.slug,
      workflowId: workflow.id,
      coordinatorRoleId: coordinator.id,
    };
  }

  test("setup: two projects, one shared search marker across them, one completed task", async ({
    page,
  }) => {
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
    client = createTrpcClient(origin, cookieHeader);

    // A random, non-dictionary token so `websearch_to_tsquery` matches it as a
    // literal word (no stemming collisions with other seeded/fixture data).
    sharedTerm = `zzsearchmark${uniqueSuffix()}`;

    const a = await createProjectWithWorkflow("sbsearch-a");
    projectAId = a.projectId;
    projectASlug = a.slug;
    const taskA = await client.task.create.mutate({
      projectId: projectAId,
      workflowId: a.workflowId,
      slug: `task-${uniqueSuffix()}`,
      title: `${sharedTerm} alpha widget`,
      content: "Content for the alpha search fixture.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    taskAId = taskA.id;
    taskANumber = String(taskA.number);

    await client.e2e.injectAgent.mutate({
      projectId: projectAId,
      taskId: taskAId,
      roleId: a.coordinatorRoleId,
      wireName: "coordinator",
    });
    const mcp = await createE2eMcpClient(origin, {
      projectId: projectAId,
      task: `task_${taskANumber}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    documentSearchTerm = `zzdocbody${uniqueSuffix()}`;
    for (let index = 1; index <= 7; index += 1) {
      await mcp.callToolJson("create_document", {
        title: `Sidebar document ${String(index)} ${uniqueSuffix()}`,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: `## Detail\n\n${index === 1 ? documentSearchTerm : "Ordinary sidebar fixture prose."}`,
        rationale: "Seed task-owned document navigation coverage.",
      });
    }
    taskADocuments = (
      await client.document.list.query({ projectId: projectAId, taskId: taskAId, limit: 20 })
    ).items;
    expect(taskADocuments).toHaveLength(7);
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectAId,
      taskId: taskAId,
      preset: "executing",
    });

    // A role whose snippet is far wider than the palette: role rows render as
    // `<button>`s, and the layout test needs one whose content could push it
    // past the list's width.
    roleTerm = `zzrolemark${uniqueSuffix()}`;
    const layoutRole = await client.role.create.mutate({
      projectId: projectAId,
      name: `layout-${roleTerm}`,
      description: roleTerm,
      // The snippet is description + system prompt, so this pads it out.
      systemPrompt: "searchpalettelayoutfixture ".repeat(40),
      agent: { type: "claude", model: "claude" },
    });
    if (!layoutRole) throw new Error("Failed to create layout role");
    layoutRoleId = layoutRole.id;

    const b = await createProjectWithWorkflow("sbsearch-b");
    projectBId = b.projectId;
    const taskB = await client.task.create.mutate({
      projectId: projectBId,
      workflowId: b.workflowId,
      slug: `task-${uniqueSuffix()}`,
      title: `${sharedTerm} beta widget`,
      content: "Content for the beta search fixture.",
      requirePlanApproval: false,
    });
    taskBId = taskB.id;

    // A third task, in project A, marked `completed` via the E2E-only status
    // endpoint so it drops out of the default (non-archived) sidebar list and
    // surfaces only through the project's archive view.
    doneTaskTitle = `done marker ${uniqueSuffix()}`;
    const doneTask = await client.task.create.mutate({
      projectId: projectAId,
      workflowId: a.workflowId,
      slug: `task-${uniqueSuffix()}`,
      title: doneTaskTitle,
      content: "Content for the done-collapse fixture.",
      requirePlanApproval: false,
    });
    doneTaskId = doneTask.id;
    doneTaskNumber = String(doneTask.number);
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectAId,
      taskId: doneTaskId,
      preset: "closed_success",
    });
    // A Backlog task whose title holds the done task's title and number: text
    // hits for both queries, so only the number match can put the archived
    // task first.
    const mentionTask = await client.task.create.mutate({
      projectId: projectAId,
      workflowId: a.workflowId,
      slug: `task-${uniqueSuffix()}`,
      title: `${doneTaskTitle} follow-up ${doneTaskNumber}`,
      content: "Backlog task that mentions the archived fixture's number.",
      requirePlanApproval: false,
    });
    mentionTaskId = mentionTask.id;
    relatedChildTitle = `related child ${uniqueSuffix()}`;
    const relatedChild = await client.task.create.mutate({
      projectId: projectAId,
      workflowId: a.workflowId,
      slug: `task-${uniqueSuffix()}`,
      title: relatedChildTitle,
      content: "Active child of the completed sidebar fixture.",
      requirePlanApproval: false,
      relatedTaskId: doneTaskId,
    });
    relatedChildId = relatedChild.id;

    const createLong = async (title: string, relatedTaskId?: string) =>
      (
        await client.task.create.mutate({
          projectId: projectAId,
          workflowId: a.workflowId,
          slug: `task-${uniqueSuffix()}`,
          title,
          content: "Long-title related chain fixture for the row tooltip.",
          requirePlanApproval: false,
          ...(relatedTaskId ? { relatedTaskId } : {}),
        })
      ).id;
    longChain.root.title = `long root ${uniqueSuffix()} is the oldest related ancestor and its title keeps going well past the sidebar row and the old label cap of the tooltip, then on past its width`;
    longChain.root.id = await createLong(longChain.root.title);
    longChain.ancestor.title = `long ancestor ${uniqueSuffix()} ${"W".repeat(145)} with more words`;
    longChain.ancestor.id = await createLong(longChain.ancestor.title, longChain.root.id);
    longChain.parent.title = `long parent ${uniqueSuffix()} ${"W".repeat(145)} then more words after it`;
    longChain.parent.id = await createLong(longChain.parent.title, longChain.ancestor.id);
    longChain.child.title = `long child ${uniqueSuffix()} is the hovered task whose whole title the tooltip must show even though the sidebar row itself cuts it off early and well before its end`;
    longChain.child.id = await createLong(longChain.child.title, longChain.parent.id);
  });

  test("global search: mouse and Enter activate cross-project results", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await test.step("mouse opens a cross-project result and closes the palette", async () => {
      await page.goto("/home");

      const input = await openSearchPalette(page, UI_TIMEOUT);
      const palette = page.getByTestId("search-palette");
      await expect(palette).toBeVisible({ timeout: UI_TIMEOUT });
      await input.fill(sharedTerm);

      const resultA = page.getByTestId(`search-palette-result-backlog:${taskAId}`);
      const resultB = page.getByTestId(`search-palette-result-backlog:${taskBId}`);
      // Both projects' matching tasks show in the SAME palette — this is the
      // cross-project behavior that replaces the old per-project search box.
      await expect(resultA).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(resultB).toBeVisible({ timeout: UI_TIMEOUT });

      await resultA.click();
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${projectASlug}/${taskANumber}$`),
        {
          timeout: UI_TIMEOUT,
        },
      );
      // Clicking a result closes the palette (`onOpenChange(false)` on activate).
      await expect(palette).toHaveCount(0);
    });
    await test.step("Enter opens the top result from a fresh home page", async () => {
      await page.goto("/home");

      const input = await openSearchPalette(page, UI_TIMEOUT);
      // Task B ranks level with A on the shared term; "alpha" matches A alone,
      // which puts A first, the row Enter activates.
      await input.fill(`${sharedTerm} alpha`);
      await expect(page.locator('[data-testid^="search-palette-result-"]').first()).toHaveAttribute(
        "data-testid",
        `search-palette-result-backlog:${taskAId}`,
        { timeout: UI_TIMEOUT },
      );

      await input.press("Enter");
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${projectASlug}/${taskANumber}$`),
        {
          timeout: UI_TIMEOUT,
        },
      );
    });
  });

  test("global search: a task number query opens that archived task, text keeps Backlog first", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    const rows = page.locator('[data-testid^="search-palette-result-"]');

    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(doneTaskTitle);
    await expect(page.getByTestId(`search-palette-result-archive:${doneTaskId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(rows.first()).toHaveAttribute(
      "data-testid",
      `search-palette-result-backlog:${mentionTaskId}`,
    );

    for (const query of [doneTaskNumber, `#${doneTaskNumber}`]) {
      await input.fill(query);
      await expect(rows.first()).toHaveAttribute(
        "data-testid",
        `search-palette-result-archive:${doneTaskId}`,
        { timeout: UI_TIMEOUT },
      );
      await expect(
        page.getByTestId(`search-palette-result-backlog:${mentionTaskId}`),
      ).toBeVisible();
      await input.press("Enter");
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${projectASlug}/${doneTaskNumber}$`),
        { timeout: UI_TIMEOUT },
      );
      if (query === doneTaskNumber) await openSearchPalette(page, UI_TIMEOUT);
    }
  });

  test("global search: typing at 250ms and 400ms per key sends one search per query", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.focus();
    await page.clock.install();
    const searches: string[] = [];
    page.on("request", (request) => {
      const url = decodeURIComponent(request.url());
      if (url.includes("/api/trpc/search.everything")) searches.push(url);
    });

    // Traced keystrokes land 250 to 400ms apart. The palette's debounce has to
    // outlast both, or every character becomes a request.
    // Each pass types a different query: a repeated one would be answered
    // from the react-query cache without a request.
    for (const [delay, query] of [
      [250, sharedTerm],
      [400, `${sharedTerm} alpha`],
    ] as const) {
      searches.length = 0;
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
      try {
        for (const [index, letter] of Array.from(query).entries()) {
          if (index > 0) await page.clock.runFor(delay);
          await page.keyboard.insertText(letter);
        }
        expect(searches).toHaveLength(0);
      } finally {
        await page.clock.resume();
      }
      await expect(page.getByTestId(`search-palette-result-backlog:${taskAId}`)).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => searches.length).toBe(1);
      expect(searches[0]).toContain(query);
      await input.fill("");
    }
  });

  test("global search: a superseded search request is aborted", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    const input = await openSearchPalette(page, UI_TIMEOUT);

    // Hold the first search open so typing more has something to supersede.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let routed = 0;
    await page.route("**/api/trpc/search.everything**", async (route) => {
      routed += 1;
      if (routed === 1) await held;
      await route.continue().catch(() => undefined);
    });

    const firstRequest = page.waitForRequest((request) =>
      decodeURIComponent(request.url()).includes("/api/trpc/search.everything"),
    );
    await input.fill(sharedTerm.slice(0, -4));
    const first = await firstRequest;
    const firstFailed = page.waitForEvent("requestfailed", {
      predicate: (request) => request === first,
      timeout: UI_TIMEOUT,
    });

    await input.fill(sharedTerm);
    await firstFailed;
    await expect(page.getByTestId(`search-palette-result-backlog:${taskAId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    expect(decodeURIComponent(first.url())).not.toContain("batch=1");
    release();
    await unroute(page, "**/api/trpc/search.everything**");
  });

  test("global search: role rows span the list and a tab switch updates the list before its response", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    const input = await openSearchPalette(page, UI_TIMEOUT);
    const list = page.getByTestId("search-palette").getByRole("listbox");

    await test.step("a role row is full width, left-aligned, and never scrolls the list", async () => {
      await input.fill(roleTerm);
      await page.getByTestId("search-palette-seg-role").click();
      const row = page.getByTestId(`search-palette-result-role:${layoutRoleId}`);
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
      const box = await row.evaluate((el) => {
        const listEl = el.closest('[role="listbox"]');
        if (!(listEl instanceof HTMLElement)) throw new Error("result row outside the listbox");
        const style = getComputedStyle(listEl);
        const inner =
          listEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return {
          rowWidth: el.getBoundingClientRect().width,
          inner,
          textAlign: getComputedStyle(el).textAlign,
          scrollWidth: listEl.scrollWidth,
          clientWidth: listEl.clientWidth,
        };
      });
      expect(Math.abs(box.rowWidth - box.inner)).toBeLessThanOrEqual(1);
      expect(["left", "start"]).toContain(box.textAlign);
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    });

    await test.step("tab switches render from rows in hand while the search is held", async () => {
      await page.getByTestId("search-palette-seg-all").click();
      await input.fill(sharedTerm);
      const resultA = page.getByTestId(`search-palette-result-backlog:${taskAId}`);
      await expect(resultA).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(list).toBeVisible();

      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/trpc/search.everything**", async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      });

      // All → Backlog: the All response already holds Backlog's rows.
      const backlogRequest = page.waitForRequest((request) =>
        decodeURIComponent(request.url()).includes("/api/trpc/search.everything"),
      );
      await page.getByTestId("search-palette-seg-backlog").click();
      await backlogRequest;
      await expect(page.getByTestId("search-palette-seg-backlog")).toHaveClass(/\bactive\b/);
      await expect(resultA).toBeVisible();

      // Backlog → Roles: no role rows in hand, so the old tab's rows go and
      // the loading line shows.
      const rolesRequest = page.waitForRequest((request) =>
        decodeURIComponent(request.url()).includes("/api/trpc/search.everything"),
      );
      await page.getByTestId("search-palette-seg-role").click();
      await rolesRequest;
      await expect(resultA).toHaveCount(0);
      await expect(page.getByTestId("search-palette-loading")).toBeVisible();

      release();
      await expect(page.getByTestId("search-palette-empty")).toBeVisible({ timeout: UI_TIMEOUT });
      await unroute(page, "**/api/trpc/search.everything**");
    });
  });

  test("global search: a failed refetch hides cached results and Enter does nothing", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await page.goto("/home");
    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(sharedTerm);
    await expect(page.getByTestId(`search-palette-result-backlog:${taskAId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // Reconnect invalidates search.everything, so the open palette refetches
    // the same key while react-query keeps its successful data.
    await page.route("**/api/trpc/search.everything**", (route) =>
      route.fulfill({ status: 500, contentType: "text/plain", body: "search down" }),
    );
    await sock.disconnect();
    await sock.waitForAutoReconnect();

    await expect(page.getByTestId("search-palette-error")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`search-palette-result-backlog:${taskAId}`)).toHaveCount(0);
    await input.press("Enter");
    await expect(page.getByTestId("search-palette-error")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/home");
    await unroute(page, "**/api/trpc/search.everything**");
  });

  test("task document rows sit in the right sidebar and open their revision diff", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/task/${taskAId}`);

    const leftSidebar = page.locator('[data-side="left"][data-slot="sidebar-container"]');
    await expect(leftSidebar).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(leftSidebar.locator('[data-testid^="sidebar-document-"]')).toHaveCount(0);
    for (const document of taskADocuments) {
      await expect(leftSidebar.getByText(document.title, { exact: true })).toHaveCount(0);
    }

    // Every task document is its own row in the right sidebar; past the
    // section head the rest fold behind a "more" row.
    const documentRows = page.locator('[data-testid^="sidebar-document-"]');
    await expect(documentRows).toHaveCount(5, { timeout: UI_TIMEOUT });
    await page.getByTestId("sidebar-documents-more").click();
    await expect(documentRows).toHaveCount(7);

    const opened = taskADocuments[0];
    if (!opened) throw new Error("Expected a seeded sidebar document");
    const openedRef = opened.resultRef.replace(/-\d+$/, "");
    await page.getByTestId(`sidebar-document-${openedRef}`).click();
    // A document the task created opens as its revision diff, rendering the
    // created revision's markdown alone; the header names that revision.
    const drawer = page.getByRole("dialog", { name: opened.title });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByTestId("document-diff-new-body")).toBeVisible();
    // Nothing to compare a new document with: no mode switcher, no Expand.
    await expect(drawer.getByTestId("content-mode-new")).toHaveCount(0);
    await expect(drawer.getByRole("button", { name: "Expand drawer", exact: true })).toHaveCount(0);
    await expect(
      drawer
        .locator('[data-slot="ref-header"]')
        .getByRole("button", { name: "Copy ref", exact: true }),
    ).toHaveAttribute("data-copy-ref", opened.resultRef);
  });

  test("global search opens a document result on its canonical page", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");

    const searched = taskADocuments.find((document) => document.seq === 1);
    if (!searched) throw new Error("Expected the body-search document");
    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(documentSearchTerm);
    const result = page.getByTestId(`search-palette-result-document:${searched.id}`);
    await expect(result).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("search-palette")).toContainText("Docs");

    await result.click();
    await page.waitForURL(
      new RegExp(
        `/${seed.organizationHandle}/${projectASlug}/documents/doc_${String(searched.seq)}$`,
      ),
      { timeout: UI_TIMEOUT },
    );
    // The page opens read-only on the current revision, title as heading.
    await expect(page.getByTestId("document-page").getByTestId("document-view-title")).toHaveText(
      searched.title,
    );
    await expect(page.getByTestId("search-palette")).toHaveCount(0);
  });

  test("global search: a non-matching query shows the empty state (no stray navigation)", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");

    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(`zzznomatch${uniqueSuffix()}`);

    const empty = page.getByTestId("search-palette-empty");
    await expect(empty).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(empty).toContainText("No matches", { timeout: UI_TIMEOUT });
    await expect(page).toHaveURL("/home");

    // Escape closes the palette (the query resets on next open).
    await input.press("Escape");
    await expect(page.getByTestId("search-palette")).toHaveCount(0);
  });

  test("archive view: hidden until toggled, then lists the completed task alone", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${projectAId}`);

    const doneToggle = page.getByTestId(`sidebar-done-toggle-${projectAId}`);
    const liveRow = page.getByTestId(`sidebar-task-link-${mentionTaskId}`);
    await expect(liveRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(doneToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId(`sidebar-done-list-${projectAId}`)).toHaveCount(0);

    await revealRowControl(page.getByTestId(`sidebar-project-link-${projectAId}`), doneToggle);
    await doneToggle.click();
    await expect(doneToggle).toHaveAttribute("aria-pressed", "true");
    await expect(liveRow).toBeHidden();
    const doneList = page.getByTestId(`sidebar-done-list-${projectAId}`);
    await expect(doneList).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(doneList).toContainText(doneTaskTitle, { timeout: UI_TIMEOUT });

    // The done task renders once, in the open archive. A leaked flat row, or
    // a related-ancestor copy under its child, would make this count 2.
    await expect(doneList.getByTestId(`sidebar-task-link-${doneTaskId}`)).toHaveCount(1);
    await expect(page.getByTestId(`sidebar-task-link-${doneTaskId}`)).toHaveCount(1);
  });

  test("related chain: the row tooltip names the completed parent under the task", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${projectAId}`);

    const row = page.getByTestId(`sidebar-task-link-${relatedChildId}`);
    await expect(row).toContainText(relatedChildTitle, { timeout: UI_TIMEOUT });
    // No disclosure on the row, and the archived parent is not in the pane.
    await expect(page.getByTestId(`sidebar-task-link-${doneTaskId}`)).toHaveCount(0);

    await row.hover();
    const tooltip = page.getByTestId(`sidebar-task-tooltip-${relatedChildId}`);
    await expect(tooltip).toContainText(relatedChildTitle, { timeout: UI_TIMEOUT });
    await expect(tooltip.getByTestId(`sidebar-task-tooltip-chain-${doneTaskId}`)).toContainText(
      doneTaskTitle,
    );
  });
  test("row tooltip shows long related titles in full", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${projectAId}`);

    await page.getByTestId(`sidebar-task-link-${longChain.child.id}`).hover();
    await expect(page.getByTestId(`sidebar-task-tooltip-${longChain.child.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    for (const line of Object.values(longChain)) {
      expect(line.title.length).toBeGreaterThan(120);
      const title = page.getByTestId(`sidebar-task-tooltip-title-${line.id}`);
      await expect(title).toHaveText(line.title, { timeout: UI_TIMEOUT });
      const box = await title.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        lines: el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(box.overflow).toBeLessThanOrEqual(0);
      expect(box.lines).toBeGreaterThan(1.5);
    }
  });

  test("row tooltip scrolls within a short viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 240 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${projectAId}`);

    await page.getByTestId(`sidebar-task-link-${longChain.child.id}`).hover();
    const body = page.getByTestId(`sidebar-task-tooltip-${longChain.child.id}`);
    await expect(body).toBeVisible({ timeout: UI_TIMEOUT });
    const rootTitle = body.getByTestId(`sidebar-task-tooltip-title-${longChain.root.id}`);
    const childTitle = body.getByTestId(`sidebar-task-tooltip-title-${longChain.child.id}`);
    await expect(rootTitle).toHaveText(longChain.root.title, { timeout: UI_TIMEOUT });
    await expect
      .poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(0);
    const box = await body.boundingBox();
    if (!box) throw new Error("Tooltip body has no box");
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(240);

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await expect(body).toBeVisible();
    expect(await isWithinScrollport(body, rootTitle)).toBe(true);
    await page.mouse.wheel(0, 1000);
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(body).toBeVisible();
    await expect.poll(() => isWithinScrollport(body, childTitle)).toBe(true);
  });

  test.describe("touch", () => {
    test.use({ hasTouch: true, viewport: { width: 1280, height: 240 } });

    test("touching inside the row tooltip keeps it open", async ({ page }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `/api/go/project/${projectAId}`);
      const url = page.url();

      // First tap opens the tooltip and holds back the row's navigation.
      await page.getByTestId(`sidebar-task-link-${longChain.child.id}`).tap();
      const body = page.getByTestId(`sidebar-task-tooltip-${longChain.child.id}`);
      await expect(body).toBeVisible({ timeout: UI_TIMEOUT });
      expect(page.url()).toBe(url);

      const box = await body.boundingBox();
      if (!box) throw new Error("Tooltip body has no box");
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(body).toBeVisible();
      await body.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect
        .poll(() =>
          isWithinScrollport(
            body,
            page.getByTestId(`sidebar-task-tooltip-title-${longChain.child.id}`),
          ),
        )
        .toBe(true);

      // A tap outside the row and the tooltip closes it.
      await page.touchscreen.tap(1270, 230);
      await expect(body).toHaveCount(0, { timeout: UI_TIMEOUT });
    });

    test("phone: the row tooltip opens below the row inside the screen width", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `/api/go/project/${projectAId}`);
      await page.getByRole("button", { name: /^Open navigation/ }).click();
      const drawer = page.locator('[data-slot="mobile-drawer-content"][data-side="left"]');
      const row = drawer.getByTestId(`sidebar-task-link-${longChain.child.id}`);
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });

      await row.tap();
      const body = page.getByTestId(`sidebar-task-tooltip-${longChain.child.id}`);
      await expect(body).toBeVisible({ timeout: UI_TIMEOUT });
      const [rowBox, bodyBox] = await Promise.all([row.boundingBox(), body.boundingBox()]);
      if (!rowBox || !bodyBox) throw new Error("Row or tooltip has no box");
      expect(bodyBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height);
      expect(bodyBox.x).toBeGreaterThanOrEqual(0);
      expect(bodyBox.x + bodyBox.width).toBeLessThanOrEqual(390);
      for (const line of Object.values(longChain)) {
        const title = page.getByTestId(`sidebar-task-tooltip-title-${line.id}`);
        await expect(title).toHaveText(line.title);
        const box = await title.boundingBox();
        if (!box) throw new Error("Tooltip title has no box");
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        // Wide enough to read: well over the sliver beside the drawer.
        expect(box.width).toBeGreaterThan(150);
      }
    });
  });

  test("setup: a scrollable Tasks pane with a related pair", async () => {
    const project = await createProjectWithWorkflow("sbhover");
    scrollProjectId = project.projectId;
    const create = async (title: string, relatedTaskId?: string) =>
      (
        await client.task.create.mutate({
          projectId: project.projectId,
          workflowId: project.workflowId,
          slug: `task-${uniqueSuffix()}`,
          title,
          content: "Sidebar hover/scroll fixture.",
          requirePlanApproval: false,
          ...(relatedTaskId ? { relatedTaskId } : {}),
        })
      ).id;
    // Enough rows that the pane scrolls well past one viewport.
    for (let index = 0; index < 40; index += 1) {
      const id = await create(`hover filler ${String(index)} ${uniqueSuffix()}`);
      if (index === 0) hoverFillerId = id;
    }
    hoverParentId = await create(`hover parent ${uniqueSuffix()}`);
    hoverChildId = await create(`hover child ${uniqueSuffix()}`, hoverParentId);
    hoverUnrelatedId = await create(`hover unrelated ${uniqueSuffix()}`);
  });

  test("row tooltip opens on a stationary hover and on keyboard focus", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${scrollProjectId}`);

    const child = page.getByTestId(`sidebar-task-link-${hoverChildId}`);
    await expect(child).toBeVisible({ timeout: UI_TIMEOUT });
    await child.hover();
    await expect(page.getByTestId(`sidebar-task-tooltip-${hoverChildId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    const unrelated = page.getByTestId(`sidebar-task-link-${hoverUnrelatedId}`);
    await page.mouse.move(0, 0);
    await expect(page.getByTestId(`sidebar-task-tooltip-${hoverChildId}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    // Keyboard modality: leave the row and Tab back onto it.
    await unrelated.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(unrelated).toBeFocused();
    await expect(page.getByTestId(`sidebar-task-tooltip-${hoverUnrelatedId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("hover then scroll: rows scrolled under a resting pointer open no tooltip", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${scrollProjectId}`);
    const filler = page.getByTestId(`sidebar-task-link-${hoverFillerId}`);
    await expect(filler).toBeAttached({ timeout: UI_TIMEOUT });
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: UI_TIMEOUT });

    // The pane's scroll container, scrolled so the fixture project's first row
    // sits just inside its top; the pointer rests on that row. Anchoring on the
    // fixture's own rows keeps the wheel scroll below landing on its long run
    // of filler rows, whatever other projects the pane lists above it.
    const start = await filler.evaluate((link) => {
      let scroller: HTMLElement | null = link.parentElement;
      while (scroller) {
        const { overflowY } = getComputedStyle(scroller);
        if (
          (overflowY === "auto" || overflowY === "scroll") &&
          scroller.scrollHeight > scroller.clientHeight
        )
          break;
        scroller = scroller.parentElement;
      }
      if (!scroller) throw new Error("The Tasks pane does not scroll");
      scroller.setAttribute("data-e2e-hover-scroller", "");
      const projectPath = (link.getAttribute("href") ?? "").replace(/\/[^/]+$/, "/");
      const row = [
        ...scroller.querySelectorAll<HTMLElement>('a[data-testid^="sidebar-task-link-"]'),
      ].find((candidate) => (candidate.getAttribute("href") ?? "").startsWith(projectPath));
      if (!row) throw new Error("No fixture task row in the pane");
      const top = scroller.getBoundingClientRect().top;
      scroller.scrollTop += row.getBoundingClientRect().top - (top + 40);
      const rect = row.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        testId: row.dataset.testid ?? "",
        scrollTop: scroller.scrollTop,
        range: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      };
    });
    expect(start.range).toBeGreaterThan(400);
    const startTaskId = start.testId.replace("sidebar-task-link-", "");

    await page.mouse.move(start.x, start.y, { steps: 4 });
    await expect(page.getByTestId(`sidebar-task-tooltip-${startTaskId}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // Log every row tooltip that mounts from here on.
    await page.evaluate(() => {
      const opened: string[] = [];
      (window as Window & { __e2eOpenedTooltips?: string[] }).__e2eOpenedTooltips = opened;
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            const bodies = node.matches('[data-testid^="sidebar-task-tooltip-"]')
              ? [node]
              : [...node.querySelectorAll<HTMLElement>('[data-testid^="sidebar-task-tooltip-"]')];
            for (const body of bodies) opened.push(body.dataset.testid ?? "");
          }
      }).observe(document.body, { childList: true, subtree: true });
    });

    const underPointer = () =>
      page.evaluate(
        () =>
          document
            .querySelector('.row-host:hover a[data-testid^="sidebar-task-link-"]')
            ?.getAttribute("data-testid") ?? "",
      );
    for (let step = 0; step < 3; step += 1) await page.mouse.wheel(0, 120);
    // Wait for the whole 360px: a `scroll` event still in flight once the
    // pointer moves on would mark its new spot as scrolled-under and cancel
    // the next row's hover open below.
    await expect
      .poll(
        async () =>
          Math.round(
            (await page.evaluate(
              () => document.querySelector("[data-e2e-hover-scroller]")?.scrollTop ?? 0,
            )) - start.scrollTop,
          ),
        { timeout: UI_TIMEOUT },
      )
      .toBe(360);
    // The browser re-targets hover after the scroll: a different row is under the pointer.
    let restingTestId = "";
    await expect(async () => {
      restingTestId = await underPointer();
      expect(restingTestId).toMatch(/^sidebar-task-link-/);
      expect(restingTestId).not.toBe(start.testId);
    }).toPass({ timeout: UI_TIMEOUT });

    const opened = await page.evaluate(
      () => (window as Window & { __e2eOpenedTooltips?: string[] }).__e2eOpenedTooltips ?? [],
    );
    test.info().annotations.push({
      type: "tooltips mounted during scroll",
      description: `${String(opened.length)} (start row ${start.testId})`,
    });
    expect(opened).toEqual([]);
    await expect(page.locator('[data-testid^="sidebar-task-tooltip-"]')).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });

    // A real pointer move onto another row opens its tooltip again.
    const next = await page.evaluate((resting) => {
      const rows = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-e2e-hover-scroller] a[data-testid^="sidebar-task-link-"]',
        ),
      ];
      const index = rows.findIndex((row) => row.dataset.testid === resting);
      const row = rows[index + 1];
      if (!row) throw new Error("No row below the resting row");
      const rect = row.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        testId: row.dataset.testid ?? "",
      };
    }, restingTestId);
    await page.mouse.move(next.x, next.y, { steps: 4 });
    await expect(
      page.getByTestId(next.testId.replace("sidebar-task-link-", "sidebar-task-tooltip-")),
    ).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("hovering a related row re-renders only the rows it highlights", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${scrollProjectId}`);
    const parent = page.getByTestId(`sidebar-task-link-${hoverParentId}`);
    const child = page.getByTestId(`sidebar-task-link-${hoverChildId}`);
    const unrelated = page.getByTestId(`sidebar-task-link-${hoverUnrelatedId}`);
    await expect(child).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: UI_TIMEOUT });
    for (const row of [parent, child, unrelated]) await row.scrollIntoViewIfNeeded();

    // A TaskRow render replaces the React props object on its `.row-host`
    // element (`__reactProps$*`); an unchanged object means no render. A
    // late list refetch can still re-render the pane between snapshots, so
    // the sweep retries until it runs in a quiet window.
    await expect(async () => {
      await page.mouse.move(0, 0);
      await expect(parent).not.toHaveClass(/\bbg-bubble\b/);
      await page.evaluate(() => {
        const snapshot = new Map<Element, object>();
        for (const host of document.querySelectorAll(".row-host")) {
          const key = Object.keys(host).find((name) => name.startsWith("__reactProps$"));
          if (key) snapshot.set(host, Reflect.get(host, key) as object);
        }
        (window as Window & { __e2eRowProps?: Map<Element, object> }).__e2eRowProps = snapshot;
      });
      await child.hover();
      await expect(parent).toHaveClass(/\bbg-bubble\b/);
      await unrelated.hover();
      await expect(parent).not.toHaveClass(/\bbg-bubble\b/);
      await page.mouse.move(0, 0);
      const changed = await page.evaluate(() => {
        const snapshot = (window as Window & { __e2eRowProps?: Map<Element, object> })
          .__e2eRowProps;
        const ids: string[] = [];
        for (const [host, props] of snapshot ?? []) {
          const key = Object.keys(host).find((name) => name.startsWith("__reactProps$"));
          if (key && Reflect.get(host, key) !== props)
            ids.push(
              host
                .querySelector('a[data-testid^="sidebar-task-link-"]')
                ?.getAttribute("data-testid") ?? "",
            );
        }
        return { ids, total: snapshot?.size ?? 0 };
      });
      test.info().annotations.push({
        type: "rows re-rendered during hover sweep",
        description: `${String(changed.ids.length)} of ${String(changed.total)}`,
      });
      expect(changed.ids).toEqual([`sidebar-task-link-${hoverParentId}`]);
    }).toPass({ timeout: UI_TIMEOUT });
  });

  test("background task warm-up re-renders no Tasks pane row", async ({ page }) => {
    // Every per-task detail read the warm-up sends, batched or not, is held
    // from the first load, so the baseline predates every warmed slice.
    const detailPaths = [...new Set([...taskPageDetailPaths(false), ...taskPageDetailPaths(true)])];
    const detailRoute = new RegExp(
      `/api/trpc/(?:[^?]*,)?(?:${detailPaths.map((path) => path.replaceAll(".", "\\.")).join("|")})(?:,|\\?)`,
    );
    let releaseDetails!: () => void;
    const detailsHeld = new Promise<void>((resolve) => {
      releaseDetails = resolve;
    });
    let held = 0;
    // Unrouting while a held continue is in flight can fail that continue,
    // so the release waits for every continue.
    const continued: Promise<void>[] = [];
    await page.route(detailRoute, (route) => {
      held += 1;
      const done = detailsHeld.then(() => route.continue());
      continued.push(done);
      return done;
    });
    // The pane's own first reads (Done rows, counts, seen rows) re-render it
    // when they land, so the baseline waits until none is in flight.
    const loading = new Set<Request>();
    page.on("request", (request) => {
      if (request.url().includes("/api/trpc/") && !detailRoute.test(request.url()))
        loading.add(request);
    });
    page.on("requestfinished", (request) => loading.delete(request));
    page.on("requestfailed", (request) => loading.delete(request));
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/project/${scrollProjectId}`);
    const unrelated = page.getByTestId(`sidebar-task-link-${hoverUnrelatedId}`);
    await expect(unrelated).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => held, { timeout: UI_TIMEOUT }).toBeGreaterThan(0);
    await expect.poll(() => loading.size, { timeout: UI_TIMEOUT }).toBe(0);

    // A TaskRow render replaces the React props object on its `.row-host`.
    const baseline = await page.evaluate(async () => {
      // Two frames: the last response's render has committed.
      for (let frame = 0; frame < 2; frame += 1)
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      const snapshot = new Map<Element, object>();
      for (const host of document.querySelectorAll(".row-host")) {
        const key = Object.keys(host).find((name) => name.startsWith("__reactProps$"));
        if (key) snapshot.set(host, Reflect.get(host, key) as object);
      }
      (window as Window & { __e2eRowProps?: Map<Element, object> }).__e2eRowProps = snapshot;
      return snapshot.size;
    });
    expect(baseline).toBeGreaterThan(0);
    releaseDetails();
    await Promise.all(continued);
    await unroute(page, detailRoute);

    // Three tasks whose every page slice loaded and persisted: their reads
    // landed in the query and entity caches before the rows are compared.
    const required = [taskPageDetailPaths(false), taskPageDetailPaths(true)];
    await expect
      .poll(
        async () => {
          const paths = new Map<string, Set<string>>();
          for (const row of await readClientCacheStore<{ taskId: string; path: string }>(
            page,
            "taskSlices",
          )) {
            const set = paths.get(row.taskId) ?? new Set<string>();
            set.add(row.path);
            paths.set(row.taskId, set);
          }
          return [...paths.values()].filter((set) =>
            required.some((list) => list.every((path) => set.has(path))),
          ).length;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(3);

    const changed = await page.evaluate(async () => {
      for (let frame = 0; frame < 2; frame += 1)
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      const snapshot = (window as Window & { __e2eRowProps?: Map<Element, object> }).__e2eRowProps;
      const ids: string[] = [];
      for (const [host, props] of snapshot ?? []) {
        const key = Object.keys(host).find((name) => name.startsWith("__reactProps$"));
        if (!host.isConnected || (key && Reflect.get(host, key) !== props))
          ids.push(
            host
              .querySelector('a[data-testid^="sidebar-task-link-"]')
              ?.getAttribute("data-testid") ?? "",
          );
      }
      return ids;
    });
    expect(changed).toEqual([]);

    // A real card change still reaches its row through the entity cache:
    // with every list read held, the new title can only come from the frame.
    const listRoute = /\/api\/trpc\/(?:[^?]*,)?task\.list(?:,|\?)/;
    let releaseList!: () => void;
    const listHeld = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listContinued: Promise<void>[] = [];
    await page.route(listRoute, (route) => {
      const done = listHeld.then(() => route.continue());
      listContinued.push(done);
      return done;
    });
    const renamed = `hover renamed ${uniqueSuffix()}`;
    await client.task.update.mutate({
      projectId: scrollProjectId,
      taskId: hoverUnrelatedId,
      title: renamed,
    });
    await expect(unrelated).toContainText(renamed, { timeout: UI_TIMEOUT });
    releaseList();
    await Promise.all(listContinued);
    await unroute(page, listRoute);
  });

  // -- Every result group lands where it names ---------------------------------
  const wire = {
    projectId: "",
    projectSlug: "",
    largeTaskId: "",
    largeTaskNumber: "",
    smallTaskId: "",
    smallTaskNumber: "",
    planTaskId: "",
    workflowId: "",
    workflowName: "",
    memoryTerm: "",
    memoryDescription: "",
    oldMarker: "",
    oldEventId: "",
    workerMarker: "",
    workerEventId: "",
    smallMarker: "",
    smallEventId: "",
    smallMarkerB: "",
    smallEventIdB: "",
    planMarker: "",
    planEventId: "",
  };

  /** Task page path for a message focus request. */
  const messagePath = (taskNumber: string, eventId: string) =>
    `/${seed.organizationHandle}/${wire.projectSlug}/${taskNumber}?message=${eventId}`;

  /** The transcript row an event renders as. */
  const transcriptRow = (page: Page, eventId: string) =>
    page.locator(`.chat-row[data-event-id="${eventId}"]`);

  /** Asserts the row is landed: on screen and carrying a focus mark. Returns the mark. */
  async function expectLanded(page: Page, eventId: string): Promise<string> {
    const row = transcriptRow(page, eventId);
    await expect(row).toHaveAttribute("data-focus-activation", /\d+/, { timeout: UI_TIMEOUT });
    await expect(row).toBeInViewport();
    await expect.poll(() => new URL(page.url()).searchParams.get("message")).toBeNull();
    return (await row.getAttribute("data-focus-activation")) ?? "";
  }

  /** Whether the transcript row is unmounted or outside the transcript viewport. */
  async function rowOutOfView(page: Page, eventId: string): Promise<boolean> {
    return page.evaluate((id) => {
      const vp = document.querySelector<HTMLElement>(
        '.chat-transcript-scroll [data-slot="scroll-area-viewport"]',
      );
      if (!vp) return false;
      const row = document.querySelector(`.chat-row[data-event-id="${id}"]`);
      if (!row) return true;
      const r = row.getBoundingClientRect();
      const v = vp.getBoundingClientRect();
      return r.bottom <= v.top || r.top >= v.bottom;
    }, eventId);
  }

  async function searchAndPick(
    page: Page,
    query: string,
    key: string,
    how: "click" | "enter",
    beforeActivate?: () => Promise<void>,
  ) {
    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(query);
    const row = page.getByTestId(`search-palette-result-${key}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await beforeActivate?.();
    if (how === "click") await row.click();
    else {
      // Enter activates the highlighted row; the query names exactly one hit.
      await expect(page.locator('[data-testid^="search-palette-result-"]')).toHaveCount(1);
      await input.press("Enter");
    }
    await expect(page.getByTestId("search-palette")).toHaveCount(0);
  }

  test("setup: transcripts, a memory and a workflow for result activation", async () => {
    test.setTimeout(120_000);
    const c = await createProjectWithWorkflow("sbsearch-hits");
    wire.projectId = c.projectId;
    wire.projectSlug = c.slug;
    const worker = await client.role.create.mutate({
      projectId: c.projectId,
      name: "Worker-E2E",
      description: "Task worker",
      systemPrompt: "You work",
      agent: { type: "claude", model: "claude" },
    });
    if (!worker) throw new Error("Failed to create worker role");
    const newTask = async (title: string, requirePlanApproval = false) =>
      client.task.create.mutate({
        projectId: c.projectId,
        workflowId: c.workflowId,
        slug: `task-${uniqueSuffix()}`,
        title,
        content: "Result activation fixture.",
        requirePlanApproval,
        deliverable: "answer",
      });

    // Past setup, so the task page shows its transcript.
    const executing = (taskId: string) =>
      client.e2e.setTaskStatePreset.mutate({ projectId: c.projectId, taskId, preset: "executing" });
    const large = await newTask(`hits large ${uniqueSuffix()}`);
    await executing(large.id);
    wire.largeTaskId = large.id;
    wire.largeTaskNumber = String(large.number);
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId: c.projectId,
      taskId: large.id,
      roleId: c.coordinatorRoleId,
      wireName: "coordinator",
      state: "idle",
    });
    const workerAgent = await client.e2e.injectAgent.mutate({
      projectId: c.projectId,
      taskId: large.id,
      roleId: worker.id,
      wireName: "worker",
      state: "idle",
    });
    wire.oldMarker = `zzoldchat${uniqueSuffix()}`;
    const seeded = await client.e2e.seedLargeTranscript.mutate({
      projectId: c.projectId,
      taskId: large.id,
      agentId: coordinator.agentId,
      count: 400,
      chatMarker: wire.oldMarker,
    });
    if (!seeded.markerEventId) throw new Error("Seeded transcript has no marker row");
    wire.oldEventId = seeded.markerEventId;
    wire.workerMarker = `zzworkerchat${uniqueSuffix()}`;
    wire.workerEventId = (
      await client.e2e.injectChatMessage.mutate({
        projectId: c.projectId,
        taskId: large.id,
        kind: "agent",
        agentId: workerAgent.agentId,
        text: `Worker note ${wire.workerMarker}`,
      })
    ).eventId;

    const small = await newTask(`hits small ${uniqueSuffix()}`);
    await executing(small.id);
    wire.smallTaskId = small.id;
    wire.smallTaskNumber = String(small.number);
    wire.smallMarker = `zzsmallchat${uniqueSuffix()}`;
    wire.smallEventId = (
      await client.e2e.injectChatMessage.mutate({
        projectId: c.projectId,
        taskId: small.id,
        kind: "user",
        text: `First ${wire.smallMarker}`,
      })
    ).eventId;
    wire.smallMarkerB = `zzsmallchatb${uniqueSuffix()}`;
    wire.smallEventIdB = (
      await client.e2e.injectChatMessage.mutate({
        projectId: c.projectId,
        taskId: small.id,
        kind: "user",
        text: `Second ${wire.smallMarkerB}`,
      })
    ).eventId;

    const planned = await newTask(`hits plan ${uniqueSuffix()}`, true);
    wire.planTaskId = planned.id;
    wire.planMarker = `zzplanchat${uniqueSuffix()}`;
    wire.planEventId = (
      await client.e2e.injectChatMessage.mutate({
        projectId: c.projectId,
        taskId: planned.id,
        kind: "user",
        text: `Before the plan ${wire.planMarker}`,
      })
    ).eventId;
    await client.e2e.setTaskStatePreset.mutate({
      projectId: c.projectId,
      taskId: planned.id,
      preset: "plan_authoring",
    });
    await client.e2e.injectPendingPlan.mutate({
      projectId: c.projectId,
      taskId: planned.id,
      content: "# Plan\n\nPending at landing.",
    });

    wire.workflowName = `zzflow${uniqueSuffix()}`;
    const workflow = await client.workflow.create.mutate({
      projectId: c.projectId,
      name: wire.workflowName,
      coordinatorRoleId: c.coordinatorRoleId,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    wire.workflowId = workflow.id;

    wire.memoryTerm = `zzmemory${uniqueSuffix()}`;
    wire.memoryDescription = `Memory about ${wire.memoryTerm}`;
    // The project's default kinds include `arch`.
    const kind = (await client.memory.kinds.query({ projectId: c.projectId })).find(
      (k) => k.name === "arch",
    );
    if (!kind) throw new Error("Expected the default arch memory kind");
    await client.memory.create.mutate({
      projectId: c.projectId,
      kindId: kind.id,
      description: wire.memoryDescription,
      content: "Memory body for the search palette.",
    });
  });

  test("global search: archive, document, memory, role and workflow rows open their target", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });

    await test.step("archive row, click", async () => {
      await page.goto("/home");
      await searchAndPick(page, doneTaskTitle, `archive:${doneTaskId}`, "click");
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${projectASlug}/${doneTaskNumber}$`),
        { timeout: UI_TIMEOUT },
      );
    });

    await test.step("document row, Enter", async () => {
      const searched = taskADocuments.find((document) => document.seq === 1);
      if (!searched) throw new Error("Expected the body-search document");
      await page.goto("/home");
      await searchAndPick(page, documentSearchTerm, `document:${searched.id}`, "enter");
      await page.waitForURL(
        new RegExp(
          `/${seed.organizationHandle}/${projectASlug}/documents/doc_${String(searched.seq)}$`,
        ),
        { timeout: UI_TIMEOUT },
      );
    });

    for (const how of ["click", "enter"] as const) {
      await test.step(`memory row, ${how}`, async () => {
        await page.goto("/home");
        const input = await openSearchPalette(page, UI_TIMEOUT);
        await input.fill(wire.memoryTerm);
        await page.getByTestId("search-palette-seg-memory").click();
        const row = page.locator('[data-testid^="search-palette-result-memory:"]');
        await expect(row).toHaveCount(1, { timeout: UI_TIMEOUT });
        if (how === "click") await row.click();
        else await input.press("Enter");
        const drawer = page.getByRole("dialog").filter({ hasText: wire.memoryDescription });
        await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
        await page.keyboard.press("Escape");
        await expect(drawer).toHaveCount(0);
      });

      await test.step(`role row, ${how}`, async () => {
        await page.goto("/home");
        const input = await openSearchPalette(page, UI_TIMEOUT);
        await input.fill(roleTerm);
        await page.getByTestId("search-palette-seg-role").click();
        const row = page.getByTestId(`search-palette-result-role:${layoutRoleId}`);
        await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
        if (how === "click") await row.click();
        else await input.press("Enter");
        const drawer = page.getByRole("dialog", { name: `layout-${roleTerm}` });
        await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
        await page.keyboard.press("Escape");
        await expect(drawer).toHaveCount(0);
      });

      await test.step(`workflow row from /home, ${how}`, async () => {
        await page.goto("/home");
        await searchAndPick(page, wire.workflowName, `workflow:${wire.workflowId}`, how);
        const drawer = page.getByRole("dialog", { name: wire.workflowName });
        await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(drawer.getByText("Coordinator", { exact: true })).toBeVisible();
        expect(new URL(page.url()).pathname).toBe("/home");
        await page.keyboard.press("Escape");
        await expect(drawer).toHaveCount(0);
      });
    }
  });

  test("global search: a message row lands on its message, in another task and in this one", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });

    await test.step("click: the oldest row of a long transcript in another task", async () => {
      await page.goto("/home");
      await searchAndPick(page, wire.oldMarker, `message:${wire.oldEventId}`, "click");
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${wire.projectSlug}/${wire.largeTaskNumber}$`),
        { timeout: UI_TIMEOUT },
      );
      await expectLanded(page, wire.oldEventId);
    });

    await test.step("Enter from another mounted task: a worker's message hidden by the coordinator filter", async () => {
      // Starting on a task page, the hit switches tasks in place.
      await gotoResolved(page, `/api/go/task/${wire.smallTaskId}`);
      await expect(transcriptRow(page, wire.smallEventIdB)).toBeVisible({ timeout: UI_TIMEOUT });
      await searchAndPick(page, wire.workerMarker, `message:${wire.workerEventId}`, "enter");
      await page.waitForURL(
        new RegExp(`/${seed.organizationHandle}/${wire.projectSlug}/${wire.largeTaskNumber}$`),
        { timeout: UI_TIMEOUT },
      );
      await expectLanded(page, wire.workerEventId);
    });

    await test.step("click, then Enter again: the same task's message on its own page", async () => {
      await gotoResolved(page, `/api/go/task/${wire.largeTaskId}`);
      // The fresh view filters to the coordinator again; any row means it rendered.
      await expect(page.locator(".chat-row").first()).toBeVisible({ timeout: UI_TIMEOUT });
      await searchAndPick(page, wire.oldMarker, `message:${wire.oldEventId}`, "click");
      const first = await expectLanded(page, wire.oldEventId);
      // Back at the bottom, the same hit lands again as a new request. A wheel
      // gesture is the reader's scroll, so it cancels the landing's anchor;
      // the windowed list may grow near the end, so keep wheeling until the
      // landed row is out of view or unmounted.
      await page.locator(".chat-transcript-scroll").first().hover();
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, 20_000);
            return rowOutOfView(page, wire.oldEventId);
          },
          { timeout: UI_TIMEOUT },
        )
        .toBe(true);
      await searchAndPick(page, wire.oldMarker, `message:${wire.oldEventId}`, "enter", async () => {
        // Still away after the palette opened and loaded: Enter must scroll back.
        expect(await rowOutOfView(page, wire.oldEventId)).toBe(true);
      });
      await expect(transcriptRow(page, wire.oldEventId)).not.toHaveAttribute(
        "data-focus-activation",
        first,
        { timeout: UI_TIMEOUT },
      );
      await expectLanded(page, wire.oldEventId);
    });
  });

  test("global search: same-task message hits leave no history entry; modified clicks open a tab", async ({
    page,
    context,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    await searchAndPick(page, wire.smallMarker, `message:${wire.smallEventId}`, "click");
    await expectLanded(page, wire.smallEventId);
    const taskUrl = new URL(page.url()).pathname;
    await searchAndPick(page, wire.smallMarkerB, `message:${wire.smallEventIdB}`, "click");
    await expectLanded(page, wire.smallEventIdB);
    await searchAndPick(page, wire.smallMarker, `message:${wire.smallEventId}`, "enter");
    await expectLanded(page, wire.smallEventId);
    await page.goBack();
    await page.waitForURL("/home", { timeout: UI_TIMEOUT });

    await page.goForward();
    await page.waitForURL(new RegExp(`${taskUrl}$`), { timeout: UI_TIMEOUT });
    const input = await openSearchPalette(page, UI_TIMEOUT);
    await input.fill(wire.smallMarkerB);
    const row = page.getByTestId(`search-palette-result-message:${wire.smallEventIdB}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    const opened = context.waitForEvent("page");
    await row.click({ modifiers: ["ControlOrMeta"] });
    const tab = await opened;
    // The new tab opens the message URL and lands on that message itself.
    await expectLanded(tab, wire.smallEventIdB);
    expect(new URL(tab.url()).pathname).toBe(taskUrl);
    await tab.close();
    expect(new URL(page.url()).pathname).toBe(taskUrl);
    expect(new URL(page.url()).searchParams.get("message")).toBeNull();
  });

  test("global search: a message hit outranks the pending plan panel", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    await searchAndPick(page, wire.planMarker, `message:${wire.planEventId}`, "click");
    await expectLanded(page, wire.planEventId);
    await expect(page.getByText("Plan pending approval")).toHaveCount(0);
    // The landing only held the panel back: Review plan still opens it.
    await page.getByTestId("plan-review-open-primary").click();
    await expect(page.getByText("Plan pending approval")).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("message focus: ids the page cannot show settle with a toast", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const gone = page.getByText("That message is no longer in this conversation");
    for (const id of [wire.oldEventId, "zzzz", "A".repeat(65)]) {
      await page.goto(messagePath(wire.smallTaskNumber, id));
      await expect(gone.first()).toBeVisible({ timeout: UI_TIMEOUT });
      await expect.poll(() => new URL(page.url()).searchParams.get("message")).toBeNull();
      await page.evaluate(() => {
        document.querySelectorAll("[data-sonner-toast]").forEach((toast) => {
          toast.remove();
        });
      });
    }
  });

  test("message focus: a cleared conversation ends a repeat request", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const t = await client.task.create.mutate({
      projectId: wire.projectId,
      slug: `task-${uniqueSuffix()}`,
      title: `hits reset ${uniqueSuffix()}`,
      content: "Reset fixture.",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: wire.projectId,
      taskId: t.id,
      preset: "executing",
    });
    const marker = `zzresetchat${uniqueSuffix()}`;
    const { eventId } = await client.e2e.injectChatMessage.mutate({
      projectId: wire.projectId,
      taskId: t.id,
      kind: "user",
      text: `Soon cleared ${marker}`,
    });
    await page.goto(messagePath(String(t.number), eventId));
    await expectLanded(page, eventId);
    await client.task.resetConversation.mutate({ projectId: wire.projectId, taskId: t.id });
    await expect(transcriptRow(page, eventId)).toHaveCount(0, { timeout: UI_TIMEOUT });
    // In-app, inside the cache window of the first lookup.
    await page.evaluate(
      (href) => {
        window.history.pushState(null, "", href);
      },
      messagePath(String(t.number), eventId),
    );
    await expect(page.getByText("That message is no longer in this conversation")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect.poll(() => new URL(page.url()).searchParams.get("message")).toBeNull();
  });

  test("message focus: a superseded lookup cannot settle the next hit", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/task/${wire.smallTaskId}`);
    await expect(transcriptRow(page, wire.smallEventIdB)).toBeVisible({ timeout: UI_TIMEOUT });

    let releaseA!: () => void;
    const heldA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const route = /\/api\/trpc\/search\.messageTarget/;
    await page.route(route, async (r) => {
      if (!decodeURIComponent(r.request().url()).includes(wire.smallEventId)) {
        await r.continue();
        return;
      }
      await heldA;
      await r
        .fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ result: { data: { json: { visible: false } } } }),
        })
        .catch(() => undefined);
    });
    const isLookupA = (r: Request) =>
      decodeURIComponent(r.url()).includes("search.messageTarget") &&
      decodeURIComponent(r.url()).includes(wire.smallEventId);
    const lookupA = page.waitForRequest(isLookupA);
    // A's request ends (answered, or aborted when B replaces it) before the
    // final assertions, so they see whatever it could have settled.
    const lookupAEnded = new Promise<void>((resolve) => {
      const done = (r: Request) => {
        if (isLookupA(r)) resolve();
      };
      page.on("requestfinished", done);
      page.on("requestfailed", done);
    });
    await searchAndPick(page, wire.smallMarker, `message:${wire.smallEventId}`, "click");
    await lookupA;
    await searchAndPick(page, wire.smallMarkerB, `message:${wire.smallEventIdB}`, "click");
    const mark = await expectLanded(page, wire.smallEventIdB);
    releaseA();
    await unroute(page, route);
    // A's late "absent" answer settles nothing: B keeps its mark, no toast.
    await lookupAEnded;

    await expect(transcriptRow(page, wire.smallEventIdB)).toHaveAttribute(
      "data-focus-activation",
      mark,
    );
    await expect(page.getByText("That message is no longer in this conversation")).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get("message")).toBeNull();
  });

  test("message focus: a failed lookup offers Retry until it lands", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // Holds `/ws/ui` server frames on demand, so a new message stays out of
    // the page's events and only the lookup can vouch for it.
    let holding = false;
    const held: (() => void)[] = [];
    await page.routeWebSocket(/\/ws\/ui(\?|$)/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (holding) {
          held.push(() => {
            ws.send(message);
          });
        } else ws.send(message);
      });
    });
    await gotoResolved(page, `/api/go/task/${wire.smallTaskId}`);
    await expect(transcriptRow(page, wire.smallEventIdB)).toBeVisible({ timeout: UI_TIMEOUT });

    holding = true;
    const marker = `zzretrychat${uniqueSuffix()}`;
    const { eventId } = await client.e2e.injectChatMessage.mutate({
      projectId: wire.projectId,
      taskId: wire.smallTaskId,
      kind: "user",
      text: `Late ${marker}`,
    });
    const route = /\/api\/trpc\/search\.messageTarget/;
    await page.route(route, (r) =>
      r.fulfill({ status: 500, contentType: "text/plain", body: "lookup down" }),
    );
    await searchAndPick(page, marker, `message:${eventId}`, "click");
    // The live toast: a retried attempt's toast is still animating out.
    const failed = page
      .locator('[data-sonner-toast][data-removed="false"]')
      .filter({ hasText: "Couldn't look up that message" });
    const retry = failed.getByRole("button", { name: "Retry" });
    await expect(failed).toBeVisible({ timeout: UI_TIMEOUT });
    expect(new URL(page.url()).searchParams.get("message")).toBe(eventId);

    await retry.click();
    await expect(failed).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(retry).toBeVisible();

    await unroute(page, route);
    const confirmed = page.waitForResponse(
      (r) => r.url().includes("search.messageTarget") && r.status() === 200,
    );
    await retry.click();
    await confirmed;
    // The page took the server's answer while replay still holds the row back.
    await expect(page.getByTestId("task-chat-view")).toHaveAttribute(
      "data-message-target",
      "visible",
      { timeout: UI_TIMEOUT },
    );
    // Confirmed visible but not delivered yet: the request waits for replay.
    await expect(failed).toHaveCount(0);
    await expect(page.getByText("That message is no longer in this conversation")).toHaveCount(0);
    await expect(transcriptRow(page, eventId)).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get("message")).toBe(eventId);
    holding = false;
    for (const send of held.splice(0)) send();
    await expectLanded(page, eventId);
  });

  test("message focus: a later same-task hit lands after switching Team to Coordinator", async ({
    page,
  }) => {
    await client.user.updateUiPrefs.mutate({ taskChatMode: "team" });
    try {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `/api/go/task/${wire.largeTaskId}`);
      // Team mode: the worker's message shows unfiltered.
      await expect(transcriptRow(page, wire.workerEventId)).toBeVisible({ timeout: UI_TIMEOUT });
      await searchAndPick(page, wire.workerMarker, `message:${wire.workerEventId}`, "click");
      await expectLanded(page, wire.workerEventId);

      await openAccountSettings(page, "preferences");
      await page.getByTestId("prefs-task-chat-coordinator").click();
      await expect(page.getByTestId("prefs-task-chat-coordinator")).toHaveClass(/\bactive\b/);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await searchAndPick(page, wire.oldMarker, `message:${wire.oldEventId}`, "enter");
      await expectLanded(page, wire.oldEventId);
    } finally {
      await client.user.updateUiPrefs.mutate({ taskChatMode: "coordinator" });
    }
  });
});
