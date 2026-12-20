import { sealForAccount } from "./helpers/sealed-secrets";
import { z } from "zod";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { expect, test, type Page } from "@playwright/test";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { revealRowControl, switchSidebarMode } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";

/**
 * Left-sidebar folds: a project row's collapse is remembered in the browser
 * (`lib/sidebar-folds.ts`), is one state for every pane, survives a reload,
 * and opening a task of a collapsed project expands it. A project's archive
 * view is transient instead: it lasts while the page and the pane stay the
 * same, except that a click on one of its own rows carries it along, and an
 * archived task's route opens it.
 */

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

const UI_TIMEOUT = 20_000;

let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
let client: ReturnType<typeof createTrpcClient>;
let sourceRuntime: FakeRuntime | null = null;

/** A project with one open draft, one done task and a library document, so the
 *  Tasks pane has an archive and the Docs pane lists the project. */
async function seedProject() {
  const slug = `fold-${uniqueSuffix()}`;
  const project = await client.project.createForAccount.mutate({
    accountId: seed.organizationId,
    slug,
    repoUrl: "https://github.com/torvalds/linux",
    defaultBranch: "master",
    gitProvider: "github",
    gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
  });
  if (!project) throw new Error("Failed to create project");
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
  const create = async (title: string) =>
    client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `fold-${uniqueSuffix()}`,
      title,
      content: title,
      requirePlanApproval: false,
      deliverable: "answer",
    });
  const draft = await create(`Fold draft ${uniqueSuffix()}`);
  const done = await create(`Fold done ${uniqueSuffix()}`);
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: done.id,
    preset: "closed_success",
  });
  await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: `Fold doc ${uniqueSuffix()}`,
    kind: "general",
    body: "## Fold\n\nListed in the Docs pane.",
    rationale: "Give the Docs pane a row for this project.",
  });
  return { projectId: project.id, draft, done, create };
}

/** The visible pane's project header row. The Tasks pane stays mounted,
 *  hidden, under every other mode, so its copy is filtered out. */
const projectHeader = (page: Page, projectId: string) =>
  page.getByTestId(`sidebar-project-link-${projectId}`).locator("visible=true").locator("..");

/** The visible pane's project chevron, hidden in the gutter until its row is
 *  hovered. */
const projectToggle = (page: Page, projectId: string) =>
  projectHeader(page, projectId).getByTestId(`sidebar-project-toggle-${projectId}`);

/** Hovers the visible project row and clicks its chevron. */
async function toggleProject(page: Page, projectId: string): Promise<void> {
  const toggle = projectToggle(page, projectId);
  await revealRowControl(projectHeader(page, projectId), toggle);
  await toggle.click();
}

/** Hovers the project row and clicks the archive toggle (`testId`), which
 *  rests hidden while off. */
async function toggleArchive(page: Page, projectId: string, testId: string): Promise<void> {
  const archive = page.getByTestId(testId);
  await revealRowControl(projectHeader(page, projectId), archive);
  await archive.click();
}

/** Opens the ⌘K search palette from the rail's search trigger. */
async function openSearchPalette(page: Page) {
  await page.getByTestId("sidebar-global-search-trigger").click();
  const input = page.getByTestId("search-palette-input");
  await expect(input).toBeVisible({ timeout: UI_TIMEOUT });
  return input;
}

/** Records, from now on, whether an element with `testId` leaves the DOM. */
async function watchRemoval(page: Page, testId: string): Promise<() => Promise<boolean>> {
  await page.evaluate((id) => {
    const scope = window as Window & { __removed?: Record<string, boolean> };
    const removed = (scope.__removed ??= {});
    removed[id] = false;
    const selector = `[data-testid="${id}"]`;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
            removed[id] = true;
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }, testId);
  return () =>
    page.evaluate(
      (id) => (window as Window & { __removed?: Record<string, boolean> }).__removed?.[id] ?? false,
      testId,
    );
}

test.describe("Left sidebar: remembered folds", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }, testInfo) => {
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-fold-${unique}@example.com`,
      password: "password12345",
      handle: `pwfold-${unique}`,
      organizationHandle: `fold-e2e-org-${unique}`,
    });
  });

  test.afterEach(async () => {
    if (sourceRuntime) {
      await sourceRuntime.close();
      sourceRuntime = null;
    }
  });

  test.beforeEach(async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/home`);
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  });

  test("project collapse survives a reload and is shared by panes; the archive view survives neither", async ({
    page,
  }) => {
    const { projectId, draft, done } = await seedProject();
    await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    const draftRow = page.getByTestId(`sidebar-task-link-${draft.id}`);
    const doneRow = page.getByTestId(`sidebar-task-link-${done.id}`);
    const archiveId = `sidebar-done-toggle-${projectId}`;
    const archive = page.getByTestId(archiveId);
    await expect(draftRow).toBeVisible({ timeout: UI_TIMEOUT });

    // Archive on, project expanded: the draft gives way to the done row.
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await toggleArchive(page, projectId, archiveId);
    await expect(archive).toHaveAttribute("aria-pressed", "true");
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "true");
    await expect(doneRow).toBeVisible();
    await expect(draftRow).toBeHidden();

    // A reload ends it.
    await page.reload();
    await expect(draftRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await expect(doneRow).toBeHidden();

    // So does a round trip through another pane.
    await toggleArchive(page, projectId, archiveId);
    await expect(archive).toHaveAttribute("aria-pressed", "true");
    await switchSidebarMode(page, "docs");
    await switchSidebarMode(page, "user");
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await expect(draftRow).toBeVisible();
    await expect(doneRow).toBeHidden();

    // Collapsed: the project's rows are folded away, across a reload.
    await toggleProject(page, projectId);
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "false");
    await expect(draftRow).toBeHidden();
    await page.reload();
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "false", {
      timeout: UI_TIMEOUT,
    });
    await expect(draftRow).toBeHidden();

    // The same project row in the Docs pane is collapsed too; expanding it
    // there expands it in Tasks.
    await switchSidebarMode(page, "docs");
    const docsToggle = projectToggle(page, projectId);
    await expect(docsToggle).toHaveAttribute("aria-expanded", "false", { timeout: UI_TIMEOUT });
    await toggleProject(page, projectId);
    await expect(docsToggle).toHaveAttribute("aria-expanded", "true");
    await switchSidebarMode(page, "user");
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "true");
    await expect(draftRow).toBeVisible();
  });

  test("the archive view holds through its own rows and closes on any other navigation or pane change", async ({
    page,
  }) => {
    const { projectId, draft, done, create } = await seedProject();
    const gitlabTitle = `Fold gitlab ${uniqueSuffix()}`;
    const gitlab = await create(gitlabTitle);
    await client.e2e.setSidebarTaskSource.mutate({
      projectId,
      taskId: gitlab.id,
      source: "gitlab",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    const draftRow = page.getByTestId(`sidebar-task-link-${draft.id}`);
    const archiveId = `sidebar-done-toggle-${projectId}`;
    const archive = page.getByTestId(archiveId);
    const doneListId = `sidebar-done-list-${projectId}`;
    const doneList = page.getByTestId(doneListId);
    await expect(draftRow).toBeVisible({ timeout: UI_TIMEOUT });

    // A click on an archived row keeps the archive on through the navigation:
    // the list is never taken down and redrawn.
    await toggleArchive(page, projectId, archiveId);
    await expect(doneList.getByTestId(`sidebar-task-link-${done.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    const doneListRemoved = await watchRemoval(page, doneListId);
    const projectUrl = page.url();
    await doneList.getByTestId(`sidebar-task-link-${done.id}`).click();
    await expect(page).not.toHaveURL(projectUrl, { timeout: UI_TIMEOUT });
    await expect(doneList.getByTestId(`sidebar-task-link-${done.id}`)).toHaveClass(/task-sel/, {
      timeout: UI_TIMEOUT,
    });
    await expect(archive).toHaveAttribute("aria-pressed", "true");
    expect(await doneListRemoved()).toBe(false);

    // Turned off by hand, the toggle hides once the pointer leaves the row.
    await revealRowControl(projectHeader(page, projectId), archive);
    await archive.click();
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await page.mouse.move(800, 500);
    await expect(archive).toBeHidden();

    // A click on the project row leaves the page, and the archive with it.
    await toggleArchive(page, projectId, archiveId);
    await expect(archive).toHaveAttribute("aria-pressed", "true");
    const doneUrl = page.url();
    await page.getByTestId(`sidebar-project-link-${projectId}`).locator("visible=true").click();
    await expect(page).not.toHaveURL(doneUrl, { timeout: UI_TIMEOUT });
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await expect(draftRow).toBeVisible();

    // An archived task's route opens its archive, on arrival, after a reload
    // and after a round trip through another pane.
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${done.id}`);
    await expect(archive).toHaveAttribute("aria-pressed", "true", { timeout: UI_TIMEOUT });
    await expect(doneList.getByTestId(`sidebar-task-link-${done.id}`)).toBeVisible();
    await page.reload();
    await expect(archive).toHaveAttribute("aria-pressed", "true", { timeout: UI_TIMEOUT });
    await switchSidebarMode(page, "docs");
    await switchSidebarMode(page, "user");
    await expect(archive).toHaveAttribute("aria-pressed", "true", { timeout: UI_TIMEOUT });

    // ⌘K to a source task switches the pane on its own; coming back to Tasks
    // finds the archive off.
    const input = await openSearchPalette(page);
    await input.fill(gitlabTitle);
    await page
      .locator(`[data-testid^="search-palette-result-"][data-testid$=":${gitlab.id}"]`)
      .click({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("sidebar-mode-gitlab")).toHaveAttribute("aria-pressed", "true", {
      timeout: UI_TIMEOUT,
    });
    await switchSidebarMode(page, "user");
    await expect(archive).toHaveAttribute("aria-pressed", "false");
    await expect(draftRow).toBeVisible();
  });

  test("the archive view lists only the project's done rows, newest first", async ({ page }) => {
    const { projectId, draft, done, create } = await seedProject();
    const other = await seedProject();
    const live = await create(`Fold live ${uniqueSuffix()}`);
    await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: live.id, preset: "executing" });
    const newer = await create(`Fold newer done ${uniqueSuffix()}`);
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: newer.id,
      preset: "closed_success",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    const row = (id: string) => page.getByTestId(`sidebar-task-link-${id}`);
    await expect(row(draft.id)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row(live.id)).toBeVisible();
    await expect(row(other.draft.id)).toBeVisible();

    const archiveId = `sidebar-done-toggle-${projectId}`;
    await toggleArchive(page, projectId, archiveId);
    const list = page.getByTestId(`sidebar-done-list-${projectId}`);
    await expect(list.locator('[data-testid^="sidebar-task-link-"]')).toHaveCount(2, {
      timeout: UI_TIMEOUT,
    });
    expect(
      await list
        .locator('[data-testid^="sidebar-task-link-"]')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
    ).toEqual([`sidebar-task-link-${newer.id}`, `sidebar-task-link-${done.id}`]);
    await expect(row(draft.id)).toBeHidden();
    await expect(row(live.id)).toBeHidden();
    // Another project keeps its own rows.
    await expect(row(other.draft.id)).toBeVisible();
    await expect(page.getByTestId(`sidebar-done-list-${other.projectId}`)).toHaveCount(0);

    await page.getByTestId(archiveId).click();
    await expect(page.getByTestId(archiveId)).toHaveAttribute("aria-pressed", "false");
    await expect(list).toHaveCount(0);
    await expect(row(draft.id)).toBeVisible();
    await expect(row(live.id)).toBeVisible();
    await expect(row(other.draft.id)).toBeVisible();
  });

  test("reopening a source task after a manual pane switch returns to its pane", async ({
    page,
  }) => {
    const { projectId, create } = await seedProject();
    const gitlab = await create(`Fold gitlab ${uniqueSuffix()}`);
    await client.e2e.setSidebarTaskSource.mutate({
      projectId,
      taskId: gitlab.id,
      source: "gitlab",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${gitlab.id}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByTestId("sidebar-mode-gitlab")).toHaveAttribute("aria-pressed", "true", {
      timeout: UI_TIMEOUT,
    });
    const taskUrl = page.url();
    // The viewer's pane choice holds on this visit only.
    await switchSidebarMode(page, "user");
    await page.getByTestId(`sidebar-project-link-${projectId}`).locator("visible=true").click();
    await expect(page).not.toHaveURL(taskUrl, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("sidebar-mode-user")).toHaveAttribute("aria-pressed", "true");
    await page.goBack();
    await expect(page).toHaveURL(taskUrl, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("sidebar-mode-gitlab")).toHaveAttribute("aria-pressed", "true", {
      timeout: UI_TIMEOUT,
    });
    await expect(
      page.getByTestId(`sidebar-source-pane-gitlab`).getByTestId(`sidebar-task-link-${gitlab.id}`),
    ).toBeVisible();
  });

  test("opening a task of a collapsed project expands it", async ({ page }) => {
    const { projectId, draft } = await seedProject();
    await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    const toggle = projectToggle(page, projectId);
    await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: UI_TIMEOUT });
    await toggleProject(page, projectId);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${draft.id}`);
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "true", {
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toBeVisible();

    // A collapse after the reveal holds on the same task.
    await toggleProject(page, projectId);
    await expect(projectToggle(page, projectId)).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toBeHidden();
  });

  test("coming back to a collapsed project's task from another project expands it", async ({
    page,
  }) => {
    const first = await seedProject();
    const second = await seedProject();
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${first.draft.id}`);
    await suppressToastPointerEvents(page);
    // Selected means the route resolved, so the arrival reveal has run and a
    // collapse from here on is the viewer's.
    await expect(page.getByTestId(`sidebar-task-link-${first.draft.id}`)).toHaveClass(/task-sel/, {
      timeout: UI_TIMEOUT,
    });
    const toggle = projectToggle(page, first.projectId);
    await toggleProject(page, first.projectId);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Client-side navigation keeps the Tasks pane mounted.
    const firstUrl = page.url();
    await page.getByTestId(`sidebar-task-link-${second.draft.id}`).click();
    await expect(page).not.toHaveURL(firstUrl, { timeout: UI_TIMEOUT });
    await expect(projectToggle(page, first.projectId)).toHaveAttribute("aria-expanded", "false");

    await page.goBack();
    await expect(page).toHaveURL(firstUrl, { timeout: UI_TIMEOUT });
    await expect(projectToggle(page, first.projectId)).toHaveAttribute("aria-expanded", "true", {
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId(`sidebar-task-link-${first.draft.id}`)).toBeVisible();
  });
  test("source rail: a real webhook reveals its loop, source attention and fixed More overflow", async ({
    page,
    browser,
  }) => {
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `sources-${uniqueSuffix()}`,
    });
    if (!project) throw new Error("Missing source project");
    const projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Source rail",
      systemPrompt: "Coordinate",
      agent: { type: "claude", model: "sonnet" },
    });
    if (!role) throw new Error("Missing role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Source-tasks",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Missing workflow");
    sourceRuntime = await connectFakeRuntime(client, projectBaseURL(), { ackCommands: true });
    const userTask = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `user-${uniqueSuffix()}`,
      title: "User draft stays here",
      content: "Draft",
      deliverable: "answer",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
    await expect(page.getByTestId("sidebar-mode-user")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("sidebar-mode-webhook")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-mode-collab")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-mode-scheduled")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-mode-api")).toHaveCount(0);
    const loop = await client.loop.create.mutate({
      projectId,
      name: "Alert triage",
      action: "create",
      workflowId: workflow.id,
      runtimeId: sourceRuntime.runtimeId,
      runAsUserId: userTask.createdBy,
      trigger: {
        provider: "webhook",
        eventTypes: ["request"],
        samplePayload: { message: "A real alert" },
        authorityConfig: { authMode: "static_header", authHeaderName: "X-Secret" },
      },
      config: { title: "{payload.message}", product: "other" },
    });
    const credentials = z
      .object({ secret: z.string(), endpointId: z.string() })
      .parse(loop.revealOnce);
    const response = await page.request.post(`/api/hooks/w/${credentials.endpointId}`, {
      headers: { "X-Secret": credentials.secret },
      data: { message: "A real alert" },
    });
    expect(response.status()).toBe(202);
    await expect
      .poll(
        async () =>
          (await client.loop.listEvents.query({ loopId: loop.id })).events.map((event) => ({
            decision: event.decision,
            reason: event.reason,
          })),
        { timeout: 30_000 },
      )
      .toEqual([{ decision: "created", reason: null }]);
    await expect(page.getByTestId("sidebar-mode-webhook")).toBeVisible({ timeout: 30_000 });
    await switchSidebarMode(page, "webhook");
    const group = page.getByTestId(`sidebar-loop-group-${projectId}-${loop.id}`);
    await expect(group).toContainText("Alert triage");
    await expect(group).toContainText("A real alert");
    await page.screenshot({
      path: process.env.UNC_AGENT_DIR
        ? `${process.env.UNC_AGENT_DIR}/scratch/source-rail-webhook.png`
        : test.info().outputPath("source-rail-webhook.png"),
    });
    const hook = (await client.task.list.query({ projectId })).find(
      (task) => task.source === "webhook",
    );
    if (!hook) throw new Error("Webhook did not create a task");
    // The loop group folds through the server: closed survives a reload, and
    // the direct link to its task below opens it again.
    const loopDivider = page.getByTestId(`sidebar-loop-divider-${projectId}-${loop.id}`);
    await expect(loopDivider).toHaveAttribute("aria-expanded", "true");
    await loopDivider.click();
    await expect(loopDivider).toHaveAttribute("aria-expanded", "false");
    await expect(loopDivider).toHaveAttribute("title", "Alert triage, 1 tasks");
    await expect(page.getByTestId(`sidebar-task-link-${hook.id}`)).toHaveCount(0);
    await expect
      .poll(async () => (await client.sidebarFold.list.query({ projectId })).folds, {
        timeout: UI_TIMEOUT,
      })
      .toEqual({ [`loop:${loop.id}`]: false });
    await page.reload();
    await switchSidebarMode(page, "webhook");
    await expect(loopDivider).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId(`sidebar-task-link-${hook.id}`)).toHaveCount(0);
    await expect(
      page.getByTestId("sidebar-tasks-pane").getByTestId(`sidebar-task-link-${hook.id}`),
    ).toHaveCount(0);
    await expect(page.getByTestId(`sidebar-task-link-${userTask.id}`)).toBeHidden();
    const taskBySource = new Map<string, string>();
    for (const source of ["slack", "github", "gitlab", "webhook", "schedule"] as const) {
      const task = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `source-${uniqueSuffix()}`,
        title: `${source} task`,
        content: "Source fixture",
        deliverable: "answer",
      });
      await client.e2e.setSidebarTaskSource.mutate({ projectId, taskId: task.id, source });
      taskBySource.set(source, task.id);
    }
    await page
      .context()
      .addCookies([{ name: "sidebar_left_width", value: "350", url: projectBaseURL() }]);
    await page.reload();
    await expect(page.getByTestId("sidebar-mode-more")).toBeVisible();
    const rail = page.getByRole("navigation", { name: "Sidebar modes" });
    expect(
      await rail
        .locator('[data-testid^="sidebar-mode-"]')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
    ).toEqual([
      "sidebar-mode-user",
      "sidebar-mode-slack",
      "sidebar-mode-github",
      "sidebar-mode-gitlab",
      "sidebar-mode-more",
      "sidebar-mode-docs",
    ]);
    await page.getByTestId("sidebar-mode-more").click();
    await expect(page.getByRole("menu").locator('[data-testid^="sidebar-mode-"]')).toHaveCount(2);
    expect(
      await page
        .getByRole("menu")
        .locator('[data-testid^="sidebar-mode-"]')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
    ).toEqual(["sidebar-mode-webhook", "sidebar-mode-schedule"]);
    await page.keyboard.press("Escape");
    await switchSidebarMode(page, "webhook");
    await expect(rail).toHaveCSS("width", "350px");
    const more = page.getByTestId("sidebar-mode-more");
    const github = page.getByTestId("sidebar-mode-github");
    const expandedLabel = rail.locator(".lsb-mode-label.shown");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute("aria-label", "Webhook — More sources");
    await expect(page.getByTestId("sidebar-more-icon-webhook")).toBeVisible();
    await page.mouse.move(800, 500);
    await expect(expandedLabel).toHaveCount(1);
    await expect(expandedLabel).toHaveText("Webhook");
    await github.hover();
    await expect(expandedLabel).toHaveCount(1);
    await expect(expandedLabel).toHaveText("GitHub");
    await more.hover();
    await expect(expandedLabel).toHaveCount(1);
    await expect(expandedLabel).toHaveText("Webhook");
    await page.mouse.move(800, 500);
    await github.focus();
    await expect(expandedLabel).toHaveCount(1);
    await expect(expandedLabel).toHaveText("GitHub");
    await more.focus();
    await expect(expandedLabel).toHaveCount(1);
    await expect(expandedLabel).toHaveText("Webhook");
    await expect(page.getByTestId(`sidebar-loop-group-${projectId}-none`)).toContainText("No loop");
    await expect(
      page.getByTestId(`sidebar-task-link-${taskBySource.get("webhook") ?? ""}`),
    ).toBeVisible();
    const gitlabId = taskBySource.get("gitlab");
    if (!gitlabId) throw new Error("Missing GitLab fixture");
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: gitlabId,
      preset: "closed_success",
    });
    const gitlabLive = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `source-${uniqueSuffix()}`,
      title: "gitlab live task",
      content: "Source fixture",
      deliverable: "answer",
    });
    await client.e2e.setSidebarTaskSource.mutate({
      projectId,
      taskId: gitlabLive.id,
      source: "gitlab",
    });
    await page.reload();
    await switchSidebarMode(page, "gitlab");
    const gitlabPane = page.getByTestId("sidebar-source-pane-gitlab");
    const gitlabArchiveId = `sidebar-source-done-toggle-gitlab-${projectId}`;
    const gitlabArchive = page.getByTestId(gitlabArchiveId);
    await expect(gitlabPane.getByTestId(`sidebar-task-link-${gitlabLive.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(gitlabPane.getByTestId(`sidebar-task-link-${gitlabId}`)).toHaveCount(0);
    await toggleArchive(page, projectId, gitlabArchiveId);
    await expect(gitlabArchive).toHaveAttribute("aria-pressed", "true");
    await expect(
      page
        .getByTestId(`sidebar-source-done-list-gitlab-${projectId}`)
        .getByTestId(`sidebar-task-link-${gitlabId}`),
    ).toBeVisible();
    await expect(gitlabPane.getByTestId(`sidebar-task-link-${gitlabLive.id}`)).toHaveCount(0);
    await gitlabArchive.click();
    await expect(gitlabArchive).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId(`sidebar-source-done-list-gitlab-${projectId}`)).toHaveCount(0);
    await expect(gitlabPane.getByTestId(`sidebar-task-link-${gitlabLive.id}`)).toBeVisible();
    await expect(gitlabPane.getByTestId(`sidebar-task-link-${gitlabId}`)).toHaveCount(0);
    const slackId = taskBySource.get("slack");
    if (!slackId) throw new Error("Missing Slack fixture");
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: slackId,
      preset: "closed_error",
    });
    await page.reload();
    await expect(page.getByTestId("sidebar-rail-mark-slack")).toHaveAttribute("data-mark", "red");
    const scheduleId = taskBySource.get("schedule");
    if (!scheduleId) throw new Error("Missing schedule fixture");
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: scheduleId,
      preset: "closed_error",
    });
    await page.reload();
    await expect(page.getByTestId("sidebar-rail-mark-more")).toHaveAttribute("data-mark", "red");
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${hook.id}`);
    await expect(page.getByTestId("sidebar-mode-more")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId(`sidebar-task-link-${hook.id}`)).toBeVisible();
    await page.getByRole("button", { name: "Dismiss all", exact: true }).click();
    await expect(page.getByTestId("notification-sidebar-stack")).toBeHidden();
    await expect(more).toHaveAttribute("aria-label", "Webhook — More sources");
    await expect(page.getByTestId("sidebar-more-icon-webhook")).toBeVisible();
    await expect(loopDivider).toHaveAttribute("aria-expanded", "true");
    await expect(loopDivider).toHaveClass(/label-div/);
    await expect(page.getByTestId(`sidebar-loop-divider-${projectId}-none`)).toHaveClass(
      /label-div/,
    );
    // A manual collapse holds for the rest of this task visit, across a pane
    // switch; leaving for the project page and coming Back reveals it again.
    await loopDivider.click();
    await expect(loopDivider).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () => (await client.sidebarFold.list.query({ projectId })).folds, {
        timeout: UI_TIMEOUT,
      })
      .toEqual({ [`loop:${loop.id}`]: false });
    await switchSidebarMode(page, "user");
    await switchSidebarMode(page, "webhook");
    await expect(loopDivider).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId(`sidebar-task-link-${hook.id}`)).toHaveCount(0);
    const hookUrl = page.url();
    await page
      .getByTestId("sidebar-source-pane-webhook")
      .getByTestId(`sidebar-project-link-${projectId}`)
      .click();
    await expect(page).not.toHaveURL(hookUrl, { timeout: UI_TIMEOUT });
    await expect(loopDivider).toHaveAttribute("aria-expanded", "false");
    await page.goBack();
    await expect(page).toHaveURL(hookUrl, { timeout: UI_TIMEOUT });
    await expect(loopDivider).toHaveAttribute("aria-expanded", "true", { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`sidebar-task-link-${hook.id}`)).toBeVisible();
    await switchSidebarMode(page, "slack");
    // The selected tab keeps its mark.
    await expect(page.getByTestId("sidebar-rail-mark-slack")).toHaveAttribute("data-mark", "red");
    await expect(page.getByTestId("sidebar-rail-mark-more")).toHaveAttribute("data-mark", "red");
    await switchSidebarMode(page, "schedule");
    await expect(more).toHaveAttribute("aria-label", "Schedule — More sources");
    await expect(page.getByTestId("sidebar-more-icon-schedule")).toBeVisible();
    // Schedule, the only red overflow source, is itself selected: More keeps it.
    await expect(page.getByTestId("sidebar-rail-mark-more")).toHaveAttribute("data-mark", "red");
    await switchSidebarMode(page, "user");
    // A quiet draft draws no row mark, so its tab carries none.
    await expect(page.getByTestId("sidebar-rail-mark-user")).toHaveCount(0);
    await expect(page.getByTestId(`sidebar-task-link-${userTask.id}`)).toBeVisible();
    await expect(page.getByTestId("sidebar-mode-user")).toHaveAttribute("aria-pressed", "true");

    // A teammate's failure is theirs: it never lights the viewer's tab, even
    // with the person scope widened to everyone and its failed row on screen.
    const mateSuffix = uniqueSuffix();
    const mateEmail = `mate-${mateSuffix}@example.com`;
    await client.e2e.seedCollidingGitEmailMember.mutate({
      handle: `mate${mateSuffix}`,
      email: mateEmail,
      gitEmail: `mate-git-${mateSuffix}@example.com`,
    });
    const mateContext = await browser.newContext({ baseURL: projectBaseURL() });
    let mateTaskId: string;
    try {
      await loginViaApi(await mateContext.newPage(), {
        email: mateEmail,
        password: "password12345",
      });
      const mateClient = createTrpcClient(
        projectBaseURL(),
        (await mateContext.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
      );
      const mateTask = await mateClient.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `mate-${uniqueSuffix()}`,
        title: "Teammate failure",
        content: "Not yours",
        deliverable: "answer",
      });
      mateTaskId = mateTask.id;
    } finally {
      await mateContext.close();
    }
    await client.e2e.setSidebarTaskSource.mutate({
      projectId,
      taskId: mateTaskId,
      source: "github",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: mateTaskId,
      preset: "closed_error",
    });
    await page.reload();
    await switchSidebarMode(page, "github");
    // Every mounted pane draws the org's scope control; use the visible one.
    await page
      .getByTestId("sidebar-source-pane-github")
      .getByTestId(`sidebar-scope-trigger-${seed.organizationId}`)
      .click();
    await page.getByTestId(`sidebar-scope-option-everyone-${seed.organizationId}`).click();
    await expect(page.getByTestId(`sidebar-task-link-${mateTaskId}`)).toBeVisible();
    await expect(page.getByTestId("sidebar-rail-mark-github")).toHaveCount(0);
  });
});
