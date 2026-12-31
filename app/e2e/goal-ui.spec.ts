import { fakeGitLabRuntimeResults } from "./helpers/fake-gitlab-runtime";
import { REPOSITORY_BOUND_PROVISION_CAPABILITIES } from "@/server/runtime/protocol";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openQuickCreate, revealRowControl } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { gateCommandFrames } from "./helpers/command-outbox";
import { actionReadFailure, rewriteQuery } from "./helpers/trpc-request-capture";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { startFakeGitLabProvider, type FakeGitLabProvider } from "./helpers/fake-gitlab";
import { unroute } from "./helpers/routes";

/**
 * Goals B5 — UI e2e for the goal surfaces shipped by Step S (server) + C1
 * (creation toggle + sidebar goal group) + C2 (right-panel goal mode). Goal
 * state that has no runtime-free public path (goal workflows, a running goal +
 * its children, progress, a PR artifact) is staged through the
 * `E2E_DB`-gated `trpc.e2e.*` inject helpers (mirrors
 * `injectPendingPlan`). The sidebar assertions allow time for hover-revealed
 * controls to render.
 */
function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

function childCancellation(page: Page) {
  return page
    .getByTestId("child-task-transition")
    .and(page.locator('[data-transition="cancelled"]'));
}

async function followChildCancellation(page: Page, childHref: string) {
  const row = childCancellation(page);
  await expect(row).toContainText("was cancelled");
  await expect(row).toHaveAttribute("href", childHref);
  await row.click();
  await expect(page).toHaveURL(childHref);
  await expect(page.locator('[data-slot="drawer-content"]')).toHaveCount(0);
}

const testRunDir = process.env.UNC_TEST_RUN_DIR;
if (!testRunDir) throw new Error("UNC_TEST_RUN_DIR is not set by the Playwright harness");
const artifactsDir = path.join(testRunDir, "artifacts");

test.describe("Goals B5 — goal UI", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  // Load-tolerant window for browser-rendered assertions: the
  // single pglite worker shares the box with a freshly-built prod server, so
  // hover-gated / query-gated UI can take seconds to mount. tRPC assertions
  // stay tight.
  const UI_TIMEOUT = 20_000;

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let regularWorkflowId = "";
  let regularWorkflowName = "";
  let regularWorkerRoleName = "";
  let goalWorkflow: Awaited<ReturnType<typeof client.e2e.injectGoalWorkflow.mutate>>;
  let fakeRuntime: FakeRuntime | undefined;
  let fakeGitLab: FakeGitLabProvider;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
  let expectedDiagnostics: RegExp[] = [];

  test.beforeEach(({ page }) => {
    expectedDiagnostics = [];
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectOnly(expectedDiagnostics);
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    fakeGitLab = await startFakeGitLabProvider();
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-goalui-${unique}@example.com`,
      password: "password12345",
      handle: `pwgoalui-${unique}`,
      organizationHandle: `goalui-e2e-org-${unique}`,
    });
  });

  async function createRegularTask(title: string): Promise<{ id: string }> {
    const slug = `task-${uniqueSuffix()}`;
    const task = await client.task.create.mutate({
      projectId,
      workflowId: regularWorkflowId,
      slug,
      title,
      content: `Content for ${title}`,
      requirePlanApproval: false,
    });
    return task;
  }

  async function seedChildNoticeRecipient(
    projectId: string,
    taskId: string,
    workflow: { workflowId: string; coordinatorRoleId: string },
  ) {
    // The transcript row accompanies an admitted notice to the parent's coordinator.
    await client.task.setWorkflowId.mutate({ projectId, taskId, workflowId: workflow.workflowId });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: workflow.coordinatorRoleId,
      wireName: "coordinator",
      state: "working",
    });
  }

  test("setup: project + regular workflow", async ({ page }) => {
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

    const unique = uniqueSuffix();
    fakeRuntime = await connectFakeRuntime(client, origin, {
      name: `goal-ui-rt-${unique}`,
      ackCommands: true,
      capabilities: [...REPOSITORY_BOUND_PROVISION_CAPABILITIES],
      results: {
        ProviderOp: {
          ...fakeGitLabRuntimeResults(fakeGitLab),
          branch_rules: () => ({ ok: true, value: { requiresSignedCommits: false } }),
        },
      },
    });
    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `goalui-${unique}`,
      repo: {
        repoUrl: fakeGitLab.repoUrl,
        defaultBranch: "master",
        gitProvider: "gitlab",
        forgeRepoId: "1",
        gitToken: "loopback-fixture-token",
      },
    });
    projectId = project.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator-E2E",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");

    regularWorkerRoleName = "Worker-E2E";
    const worker = await client.role.create.mutate({
      projectId,
      name: regularWorkerRoleName,
      description: "Task worker with a workflow-level model override",
      systemPrompt: "You implement tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!worker) throw new Error("Failed to create worker role");

    regularWorkflowName = "Regular-E2E";
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: regularWorkflowName,
      coordinatorRoleId: coordinator.id,
      roleIds: [worker.id],
      agentOverrides: {
        [worker.id]: { type: "claude", model: "sonnet" },
      },
    });
    if (!workflow) throw new Error("Failed to create workflow");
    regularWorkflowId = workflow.id;

    // The sidebar goal seed intentionally has no pinned runtime. Keeping one
    // connected proves the child-workflow control falls back to runtime
    // capabilities and still renders inherited workflow role configs.

    // A repo-less goal still presents operational progress, but must not imply
    // that a Git base branch exists or can be amended.
    const repoLessProject = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `goalui-repoless-${uniqueSuffix()}`,
    });
    const repoLessGoal = await client.e2e.seedGoalWithChildren.mutate({
      projectId: repoLessProject.id,
      childStatuses: [],
      progressPct: 67,
      progressNote: "Coordinating work without a source repository",
      baseBranch: null,
    });
    await client.e2e.injectMemoryChanges.mutate({
      projectId: repoLessProject.id,
      taskId: repoLessGoal.goalTaskId,
    });
    expect(
      (
        await client.task.taskMetaSlice.query({
          projectId: repoLessProject.id,
          taskId: repoLessGoal.goalTaskId,
        })
      ).task.baseBranch,
    ).toBeNull();

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await gotoResolved(page, `${origin}/api/go/task/${repoLessGoal.goalTaskId}`);
      await suppressToastPointerEvents(page);
      let rightPanel = page.locator(".rside-body:visible");
      if ((await rightPanel.count()) === 0 && width < 1024) {
        await page.getByRole("button", { name: "Open task panel" }).click();
        rightPanel = page.locator(".rside-body:visible");
      }
      await expect(rightPanel).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(rightPanel.getByText("Progress", { exact: true })).toBeVisible();
      await expect(rightPanel.getByText("67%", { exact: true })).toBeVisible();
      // Children need an attached repository, so this goal has none to list.
      await expect(rightPanel.getByRole("heading", { name: "Children" })).toHaveCount(0);
      await expect(rightPanel.getByTestId("goal-base-branch-trigger")).toHaveCount(0);
      await expect(rightPanel.getByText("Base branch", { exact: true })).toHaveCount(0);

      const panelBox = await rightPanel.boundingBox();
      expect(panelBox).not.toBeNull();
      expect(panelBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((panelBox?.x ?? width + 1) + (panelBox?.width ?? 0)).toBeLessThanOrEqual(width);
      const memoryChanges = rightPanel.getByTestId("task-memory-changes");
      await expect(memoryChanges.getByRole("heading", { name: "Memories" })).toBeVisible();
      for (const status of ["pending", "conflict", "applied", "discarded"]) {
        await expect(memoryChanges.locator(`[data-memory-status="${status}"]`)).toBeVisible();
      }
      await mkdir(artifactsDir, { recursive: true });
      await rightPanel.screenshot({
        path: path.join(artifactsDir, `repo-less-goal-${String(width)}.png`),
      });
      await memoryChanges.locator('[data-memory-status="conflict"]').click();
      const memoryDrawer = page.getByTestId("memory-change-drawer");
      await expect(memoryDrawer).toBeVisible();
      await expect(memoryDrawer.getByText("Conflict marker body", { exact: true })).toBeVisible();
      await expect(memoryDrawer.getByTestId("memory-change-diff")).toBeVisible();
      await memoryDrawer.screenshot({
        path: path.join(artifactsDir, `memory-conflict-${String(width)}.png`),
      });
      await page.keyboard.press("Escape");
      await expect(memoryDrawer).not.toBeVisible();
    }
  });

  test.afterAll(async () => {
    try {
      await fakeRuntime?.close();
      // The fixture attaches the repository directly, so nothing here calls the forge.
      expect(fakeGitLab.requests).toEqual([]);
      fakeGitLab.assertNoErrors();
    } finally {
      await fakeGitLab.close();
    }
  });

  test("workflow picker: lists both kinds, marks goal workflows, and the picked workflow sets the kind", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const task = await createRegularTask("Kind by workflow");
    goalWorkflow = await client.e2e.injectGoalWorkflow.mutate({ projectId, name: "Goalflow-E2E" });
    await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
    await suppressToastPointerEvents(page);

    await expect(page.getByTestId("task-setup-content")).toBeVisible({ timeout: UI_TIMEOUT });
    // Kind is the workflow's: there is no separate Move control.
    await expect(page.getByTestId("task-setup-move-trigger")).toHaveCount(0);
    // Setup has no queue control for regular tasks or goals.
    await expect(page.getByTestId("task-setup-queue-trigger")).toHaveCount(0);

    const kindAndWorkflow = async () => ({
      kind: (await client.task.entity.query({ projectId, id: task.id }))?.kind,
      workflowId: (await client.task.taskMetaSlice.query({ projectId, taskId: task.id })).task
        .workflowId,
    });
    const workflowTrigger = page.getByTestId("task-setup-workflow-trigger");
    await expect(workflowTrigger).toContainText(regularWorkflowName, { timeout: UI_TIMEOUT });
    await expect(workflowTrigger.getByTestId("workflow-goal-marker")).toHaveCount(0);
    await workflowTrigger.click();
    const picker = page.getByTestId("task-setup-workflow-panel");
    const goalOption = picker.getByRole("button", { name: goalWorkflow.name });
    const regularOption = picker.getByRole("button", { name: regularWorkflowName });
    await expect(goalOption).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(regularOption).toBeVisible();
    await expect(goalOption.getByRole("img", { name: "Goal workflow" })).toBeVisible();
    await expect(regularOption.getByRole("img", { name: "Goal workflow" })).toHaveCount(0);

    // Picking the goal workflow adds the goal marker without a queue control.
    await goalOption.click();
    await expect(workflowTrigger).toContainText(goalWorkflow.name, { timeout: UI_TIMEOUT });
    await expect(workflowTrigger.getByRole("img", { name: "Goal workflow" })).toBeVisible();
    await expect(page.getByTestId("task-setup-queue-trigger")).toHaveCount(0);
    await expect(page.getByTestId("task-setup-primary")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect
      .poll(kindAndWorkflow)
      .toEqual({ kind: "goal", workflowId: goalWorkflow.workflowId });

    // Picking a regular workflow back makes it a task again.
    await page.keyboard.press("Escape");
    await workflowTrigger.click();
    await picker.getByRole("button", { name: regularWorkflowName }).click();
    await expect(page.getByTestId("task-setup-queue-trigger")).toHaveCount(0);
    await expect.poll(kindAndWorkflow).toEqual({ kind: "regular", workflowId: regularWorkflowId });
  });

  test("quick-create popover: goal workflows are listed with the goal marker, a standard one is the default", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    // A second regular workflow alongside the goal workflow created by the
    // previous test.
    const secondRegularWorkflowName = `Regular-E2E-2-${uniqueSuffix()}`;
    const coordinator = await client.role.create.mutate({
      projectId,
      name: `Coordinator-E2E-2-${uniqueSuffix()}`,
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");
    const secondWorkflow = await client.workflow.create.mutate({
      projectId,
      name: secondRegularWorkflowName,
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!secondWorkflow) throw new Error("Failed to create workflow");

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    await openQuickCreate(page, projectId);

    const workflowTrigger = page.getByRole("combobox", { name: "Workflow" });
    await expect(workflowTrigger).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(workflowTrigger).toContainText(regularWorkflowName);
    await expect(workflowTrigger.getByRole("img", { name: "Goal workflow" })).toHaveCount(0);
    await workflowTrigger.click();

    await expect(page.getByRole("option", { name: regularWorkflowName, exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(
      page.getByRole("option", { name: secondRegularWorkflowName, exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    const goalOption = page.getByRole("option", { name: goalWorkflow.name });
    await expect(goalOption).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(goalOption.getByRole("img", { name: "Goal workflow" })).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("a rollover refusal belongs above the composer even while the history is held", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    const { goalTaskId } = await client.e2e.seedGoalWithChildren.mutate({
      projectId,
      childStatuses: ["running"],
    });
    const copy = "Branch rollover paused. Restore the original repository and saved base branch.";
    const hint = page.getByTestId("task-rollover-refusal").and(page.getByRole("status"));
    const task = { name: "taskId", value: goalTaskId };
    let failSnapshot = true;
    await page.route("**/api/trpc/**", (route) =>
      rewriteQuery(
        route,
        "task.taskMetaSlice",
        (entry) => {
          const result = entry.result as { data: { json: object } };
          return {
            ...entry,
            result: {
              ...result,
              data: { ...result.data, json: { ...result.data.json, rolloverRefusal: copy } },
            },
          };
        },
        task,
      ),
    );
    await page.route("**/api/trpc/**", (route) =>
      failSnapshot
        ? rewriteQuery(
            route,
            "task.snapshot",
            () => {
              expectedDiagnostics.push(/Fixture action read failure.*task.snapshot/);
              return actionReadFailure();
            },
            task,
          )
        : route.fallback(),
    );

    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${goalTaskId}`);
    await expect(
      page.getByText("Task details could not be loaded.", { exact: true }),
    ).toBeVisible();
    await expect(hint).toHaveCount(0);

    const frames = await gateCommandFrames(page);
    frames.hold();
    try {
      failSnapshot = false;
      await page.reload();
      const chat = page.getByTestId("task-chat-view");
      const roll = chat
        .locator(".chat-transcript-scroll")
        .getByRole("status")
        .filter({ hasText: copy });
      const sync = chat.getByTestId("task-sync-status");
      const composer = chat.getByTestId("chat-composer");
      await expect.poll(frames.count).toBeGreaterThan(0);
      await expect(sync).toHaveAttribute("data-conversation-pending", "true");
      await expect(roll).toBeVisible();
      await expect(hint).toHaveText(copy);
      await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
      const [rollBox, composerBox] = await Promise.all([
        roll.boundingBox(),
        composer.boundingBox(),
      ]);
      if (!rollBox || !composerBox) throw new Error("Missing rollover line or composer");
      expect(rollBox.y + rollBox.height).toBeLessThanOrEqual(composerBox.y);
    } finally {
      frames.release();
    }
    await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
    await expect(hint).toBeVisible();
    await expect(hint).toHaveCount(1);
  });

  test("sidebar: a goal nests active children and their untriaged backlog on both sides", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const seeded = await client.e2e.seedGoalWithChildren.mutate({
      projectId,
      childStatuses: ["running", "review", "completed"],
    });
    const { goalTaskId, childTaskIds } = seeded;
    const runningChildId = String(childTaskIds[0]);
    // Untriaged backlog: work a child spun off, not on any queue, never started.
    const untriaged = await client.task.create.mutate({
      projectId,
      workflowId: regularWorkflowId,
      relatedTaskId: runningChildId,
      slug: `task-${uniqueSuffix()}`,
      title: `Untriaged ${uniqueSuffix()}`,
      content: "Spun off by a goal child",
      requirePlanApproval: false,
    });

    await gotoResolved(page, `${origin}/api/go/task/${goalTaskId}`);
    await suppressToastPointerEvents(page);

    // No Goals mode on the rail any more.
    await expect(page.getByTestId("sidebar-mode-goals")).toHaveCount(0);

    // The goal is one Tasks pane row, with the goal icon before its title, and
    // links to the goalie chat (human-readable task URL).
    const tasksPane = page.getByTestId("sidebar-tasks-pane");
    const goalLink = tasksPane.getByTestId(`sidebar-task-link-${goalTaskId}`);
    await expect(goalLink).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(goalLink).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(goalLink).toHaveAttribute(
      "href",
      new RegExp(`^/${seed.organizationHandle}/[^/]+/\\d+$`),
    );
    await expect(goalLink.getByTestId(`sidebar-task-goal-icon-${goalTaskId}`)).toBeVisible();

    const nestedChild = tasksPane.getByTestId(`sidebar-task-link-${runningChildId}`);
    await expect(nestedChild).toHaveCount(1);
    await expect(nestedChild).toBeVisible();
    expect(
      await nestedChild.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)),
    ).toBeGreaterThan(
      await goalLink.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)),
    );
    // Untriaged backlog nests one step under the child that spun it off.
    const nestedBacklog = tasksPane.getByTestId(`sidebar-task-link-${untriaged.id}`);
    await expect(nestedBacklog).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(nestedBacklog).toBeVisible();
    const childIndent = await nestedChild.evaluate((el) =>
      parseFloat(getComputedStyle(el).paddingLeft),
    );
    // The backlog read lands after the task list, so the row nests once it does.
    await expect
      .poll(() => nestedBacklog.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)), {
        timeout: UI_TIMEOUT,
      })
      .toBeGreaterThan(childIndent);

    // The goal's right sidebar lists the open children, with the untriaged
    // task listed right under the child that spun it off.
    const goalPanel = page.locator(".rside-body:visible");
    const childRow = goalPanel.getByTestId(`goal-child-row-${runningChildId}`);
    const backlogRow = goalPanel.getByTestId(`goal-child-row-${untriaged.id}`);
    await expect(childRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(backlogRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(backlogRow).toHaveAttribute("data-backlog", "");
    await expect(childRow).not.toHaveAttribute("data-backlog", "");
    const rowIds = await goalPanel
      .locator('[data-testid^="goal-child-row-"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid")));
    const childIndex = rowIds.indexOf(`goal-child-row-${runningChildId}`);
    expect(rowIds[childIndex + 1]).toBe(`goal-child-row-${untriaged.id}`);
    const childPad = await childRow.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
    const backlogPad = await backlogRow.evaluate((el) =>
      parseFloat(getComputedStyle(el).paddingLeft),
    );
    expect(backlogPad).toBe(childPad);
    await expect(backlogRow).toContainText("└");
    await expect(goalPanel.getByTestId("goal-children-more")).toContainText("1 done");

    // Abandon it so the remaining tests see a clean backlog.
    await client.task.updateStatus.mutate({
      projectId,
      id: untriaged.id,
      commandId: crypto.randomUUID(),
      action: { kind: "abandon", ownerKind: "task", ownerId: null },
    });
  });

  test("goal chat in concise mode links a child cancellation directly to its page", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const { goalTaskId, childTaskIds } = await client.e2e.seedGoalWithChildren.mutate({
      projectId,
      childStatuses: ["running"],
    });
    const [childId] = childTaskIds;
    if (!childId) throw new Error("Goal fixture did not create its child");
    await seedChildNoticeRecipient(projectId, goalTaskId, goalWorkflow);

    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${goalTaskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.locator("html")).toHaveAttribute("data-chat-verbose", "false");
    const child = page
      .getByTestId("sidebar-tasks-pane")
      .getByTestId(`sidebar-task-link-${childId}`);
    await expect(child).toBeVisible();
    const childHref = await child.getAttribute("href");
    if (!childHref?.startsWith("/")) throw new Error("Expected a task route for the child");
    await expect(childCancellation(page)).toHaveCount(0);

    await client.task.updateStatus.mutate({
      projectId,
      id: childId,
      ...(await renderedAbandonActionCredentials(client, projectId, childId)),
    });
    await followChildCancellation(page, childHref);
  });

  test("right panel: goal mode shows progress + children/counts + PR/CI + amend-base + Archive, hides Plan/Todos/Changes", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const seeded = await client.e2e.seedGoalWithChildren.mutate({
      projectId,
      childStatuses: ["running", "review", "completed"],
      progressPct: 42,
      progressNote: "Halfway through the child tasks",
    });
    await client.e2e.injectPrArtifact.mutate({
      projectId,
      taskId: seeded.goalTaskId,
      prNumber: 4242,
      prUrl: `${fakeGitLab.repoUrl}/-/merge_requests/4242`,
      providerId: "4242",
      ciState: "passing",
    });

    await gotoResolved(page, `${origin}/api/go/task/${seeded.goalTaskId}`);
    await suppressToastPointerEvents(page);

    // The Workflow value is replaced by the goal's child-workflow policy
    // control. It keeps the sidebar's compact value geometry and edits only the
    // allowed child workflows — never the running goal's own workflow id.
    const childWorkflowTrigger = page.getByTestId("right-sidebar-child-workflows-trigger");
    await expect(childWorkflowTrigger).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(childWorkflowTrigger).toHaveCSS("height", "24px");
    await expect(childWorkflowTrigger).toHaveCSS("font-size", "12px");
    await expect(childWorkflowTrigger).toHaveCSS("font-family", /monospace/);
    await expect(childWorkflowTrigger).toContainText("No workflow");
    // The 24px trigger and the runtime value read as one line.
    const runtimeValue = page.getByTestId("right-sidebar-runtime-value");
    await expect
      .poll(async () => {
        const [trigger, runtime] = await Promise.all([
          childWorkflowTrigger.boundingBox(),
          runtimeValue.boundingBox(),
        ]);
        if (!trigger || !runtime) return Number.POSITIVE_INFINITY;
        return Math.abs(trigger.y + trigger.height / 2 - (runtime.y + runtime.height / 2));
      })
      .toBeLessThanOrEqual(1);
    await childWorkflowTrigger.click();
    await expect(page.getByText("Allowed workflows", { exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // Focusing a workflow shows its agents in the panel's right pane.
    await page.getByTestId(`child-workflow-focus-${regularWorkflowName}`).click();
    await expect(
      page.getByRole("combobox", { name: `${regularWorkerRoleName} model` }),
    ).toContainText("sonnet", { timeout: UI_TIMEOUT });
    await page.getByTestId(`child-workflow-check-${regularWorkflowName}`).click();
    await expect
      .poll(
        async () => {
          const snap = await client.task.taskMetaSlice.query({
            projectId,
            taskId: seeded.goalTaskId,
          });
          const keys = Object.keys(snap.task.workerAgentOverrides ?? {});
          return {
            ownWorkflowId: snap.task.workflowId ?? null,
            hasExplicitPolicy: keys.length > 0,
            excludedRegularWorkflow: !keys.some((key) => key.startsWith(`${regularWorkflowId}:`)),
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        ownWorkflowId: null,
        hasExplicitPolicy: true,
        excludedRegularWorkflow: true,
      });
    await expect(childWorkflowTrigger).toContainText("No workflow*");
    await page.keyboard.press("Escape");

    // Progress bar + note. The note is no longer inline prose — the label row
    // and bar are one hover target that reveals it, so the sidebar isn't
    // dominated by several sentences of agent commentary.
    await expect(page.getByText("Progress", { exact: true })).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByText("42%", { exact: true })).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("collab-progress")).toHaveCount(0);
    await page.getByTestId("goal-progress").hover();
    await expect(page.getByText("Halfway through the child tasks")).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // Child list: the two open children as rows, the completed one behind the
    // "1 done" disclosure (`45303c31` replaced the per-status count badges with
    // the shared `SectionMoreRow`). Scoped to the right panel.
    const goalPanel = page.locator(".rside-body:visible");

    await expect(goalPanel.getByTestId("goal-queue-pause")).toHaveCount(0);

    await expect(goalPanel.getByRole("heading", { name: "Children" })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(goalPanel.getByText(/^Child \d+$/)).toHaveCount(2);
    await expect(goalPanel.getByTestId("goal-children-more")).toContainText("1 done");

    // Single PR/CI block: the row shows `#4242` and is named `PR #4242: …`.
    await expect(page.locator('.rside-body:visible [aria-label^="PR #4242:"]')).toHaveCount(1, {
      timeout: UI_TIMEOUT,
    });

    // Amend-base control.
    await expect(page.getByTestId("goal-base-branch-trigger")).toBeVisible({ timeout: UI_TIMEOUT });

    // Archive (running goal → not terminal → Archive button present). `exact`
    // avoids the left-sidebar "Hide archived tasks" toggle substring-matching.
    await expect(page.getByRole("button", { name: "Archive", exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // Regular-only sections are dropped in goal mode.
    await expect(page.getByRole("heading", { name: "Todos" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /^Changes/ })).toHaveCount(0);

    // The fake runtime deliberately rejects the rebase command. The proposed
    // override must not persist before the runtime accepts the request.
    const originalBase = (
      await client.task.taskMetaSlice.query({
        projectId,
        taskId: seeded.goalTaskId,
      })
    ).task.baseBranch;
    await page.getByTestId("goal-base-branch-trigger").click();
    const baseInput = page.getByTestId("goal-base-branch-input");
    await expect(baseInput).toBeVisible({ timeout: UI_TIMEOUT });
    await baseInput.fill("master");
    expectedDiagnostics = [
      /^console: Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
      /^tRPC 404: .*\/api\/trpc\/task\.amendGoalBase/,
      /^tRPC error NOT_FOUND: No coordinator for this task: .*\/api\/trpc\/task\.amendGoalBase/,
    ];
    await page.getByTestId("goal-base-branch-save").click();
    await expect
      .poll(
        async () => {
          const snap = await client.task.taskMetaSlice.query({
            projectId,
            taskId: seeded.goalTaskId,
          });
          return snap.task.baseBranch ?? null;
        },
        { timeout: 10_000 },
      )
      .toBe(originalBase);
  });

  test("collab UI nests linked children, shows progress and links concise transitions", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const hub = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `collab-hub-${uniqueSuffix()}`,
    });
    const linked = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      // A long, valid slug, for the narrow-row checks below.
      slug: `product-platform-release-automation-service-${uniqueSuffix()}`,
    });
    const seeded = await client.e2e.seedCollabWithLinkedChildren.mutate({
      projectId: hub.id,
      targetProjectId: linked.id,
    });
    const coordinator = await client.role.create.mutate({
      projectId: hub.id,
      name: "Collab-Coordinator",
      description: "Coordinates linked children",
      systemPrompt: "You coordinate linked child tasks.",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create collab coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId: hub.id,
      name: "Collab-E2E",
      coordinatorRoleId: coordinator.id,
      isCollabWorkflow: true,
    });
    if (!workflow) throw new Error("Failed to create collab workflow");
    await seedChildNoticeRecipient(hub.id, seeded.parentTaskId, {
      workflowId: workflow.id,
      coordinatorRoleId: coordinator.id,
    });

    // A long title beside the long slug: neither may squeeze the other away.
    const longTitle = "Update release automation for the production platform";
    // `SIDEBAR_RIGHT_MIN_WIDTH`: the narrowest the right panel can be dragged.
    const RIGHT_PANEL_MIN_WIDTH = 240;
    await client.task.update.mutate({
      projectId: linked.id,
      taskId: seeded.linkedChildTaskId,
      title: longTitle,
    });

    const progressNote = "Linked child review is underway";
    await client.e2e.setTaskProgress.mutate({
      projectId: hub.id,
      taskId: seeded.parentTaskId,
      pct: 38,
      note: progressNote,
    });
    const standaloneTasks = await Promise.all(
      ["Open control", "Done control"].map((title) =>
        client.task.create.mutate({
          projectId: linked.id,
          deliverable: "answer",
          slug: `standalone-${uniqueSuffix()}`,
          title,
          content: title,
        }),
      ),
    );
    const [openControl, doneControl] = standaloneTasks;
    if (!openControl || !doneControl) throw new Error("Standalone task fixtures were not created");
    await client.task.updateStatus.mutate({
      projectId: linked.id,
      id: doneControl.id,
      ...(await renderedAbandonActionCredentials(client, linked.id, doneControl.id)),
    });

    // Two standard workflows in the linked project for its Subtasks control.
    const linkedCoordinator = await client.role.create.mutate({
      projectId: linked.id,
      name: "Linked-Coordinator",
      description: "Coordinates linked work",
      systemPrompt: "You coordinate linked work.",
      agent: { type: "claude", model: "claude" },
    });
    if (!linkedCoordinator) throw new Error("Failed to create linked coordinator role");
    const linkedWorkflows = await Promise.all(
      ["Linked-Keep", "Linked-Drop"].map((name) =>
        client.workflow.create.mutate({
          projectId: linked.id,
          name,
          coordinatorRoleId: linkedCoordinator.id,
        }),
      ),
    );
    const [keepWorkflow, dropWorkflow] = linkedWorkflows;
    if (!keepWorkflow || !dropWorkflow) throw new Error("Failed to create linked workflows");

    await gotoResolved(page, `${origin}/api/go/task/${seeded.parentTaskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.locator("html")).toHaveAttribute("data-chat-verbose", "false");

    // A collab gets one Subtasks control per linked project below the
    // Workflow/Runtime pair; restricting it stores only that project's keys.
    const linkedSubtasks = page.getByTestId(`right-sidebar-child-workflows-trigger-${linked.slug}`);
    await expect(linkedSubtasks).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(linkedSubtasks).toContainText("All workflows");
    await expect(linkedSubtasks).toHaveCSS("font-size", "12px");
    await expect(linkedSubtasks).toHaveCSS("font-family", /monospace/);
    // The content-sized row cell must fit the whole label: `toContainText`
    // reads clipped text too, so measure the truncating span itself.
    const linkedLabelFits = () =>
      linkedSubtasks.locator("span.truncate").evaluate((el) => el.scrollWidth <= el.clientWidth);
    await expect.poll(linkedLabelFits).toBe(true);
    await linkedSubtasks.click();
    await expect(page.getByText(`Allowed workflows · ${linked.slug}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await page.getByTestId("child-workflow-check-Linked-Drop").click();
    await expect
      .poll(
        async () => {
          const snap = await client.task.taskMetaSlice.query({
            projectId: hub.id,
            taskId: seeded.parentTaskId,
          });
          const keys = Object.keys(snap.task.workerAgentOverrides ?? {});
          return {
            keeps: keys.some((key) => key.startsWith(`${keepWorkflow.id}:`)),
            drops: keys.some((key) => key.startsWith(`${dropWorkflow.id}:`)),
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ keeps: true, drops: false });
    await expect(linkedSubtasks).toContainText("*");
    await page.keyboard.press("Escape");
    // The restricted count fits beside its change marker as well.
    await expect(linkedSubtasks).toContainText(/\d+ of \d+/);
    await expect.poll(linkedLabelFits).toBe(true);

    const tasksPane = page.getByTestId("sidebar-tasks-pane");
    const projectBlock = (id: string) =>
      tasksPane.locator('[data-slot="collapsible"]').filter({
        has: page.getByTestId(`sidebar-project-link-${id}`),
      });
    const hubBlock = projectBlock(hub.id);
    const linkedBlock = projectBlock(linked.id);
    const parent = hubBlock.getByTestId(`sidebar-task-link-${seeded.parentTaskId}`);
    await expect(
      parent.getByTestId(`sidebar-task-collab-icon-${seeded.parentTaskId}`),
    ).toBeVisible();
    const linkedRowId = `sidebar-task-link-${seeded.linkedChildTaskId}`;
    const childHref = `/${seed.organizationHandle}/${linked.slug}/${String(seeded.linkedChildNumber)}`;
    const nestedChild = hubBlock.getByTestId(linkedRowId);
    await expect(nestedChild).toBeVisible();
    await expect(nestedChild).toHaveAttribute("href", childHref);
    const rowIndent = (el: Element) => parseFloat(getComputedStyle(el).paddingLeft);
    expect(await nestedChild.evaluate(rowIndent)).toBeGreaterThan(await parent.evaluate(rowIndent));
    await expect(linkedBlock.getByTestId(`sidebar-task-link-${openControl.id}`)).toBeVisible();
    await expect(linkedBlock.getByTestId(linkedRowId)).toHaveCount(0);

    const panel = page.locator(".rside-body:visible");
    const progress = panel.getByTestId("collab-progress");
    await expect(progress).toContainText("38%");
    await expect(panel.getByTestId("goal-progress")).toHaveCount(0);
    const note = page
      .locator('[data-slot="tooltip-content"]')
      .getByText(progressNote, { exact: true });
    await expect(note).toBeHidden();
    await progress.hover();
    await expect(note).toBeVisible();
    const children = panel.getByTestId("collab-children");
    await expect(children.getByRole("heading", { name: "Children" })).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // The linked child links into its own project, not the hub's.
    const linkedRow = children.getByTestId(`collab-child-row-${seeded.linkedChildTaskId}`);
    await expect(linkedRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(linkedRow).toHaveAttribute(
      "href",
      new RegExp(`/${seeded.targetProjectSlug}/${String(seeded.linkedChildNumber)}$`),
    );
    await expect(linkedRow).toHaveAttribute("data-project", seeded.targetProjectSlug);
    // User-managed is a tooltip line, never a chip on the row.
    await expect(page.getByTestId(`child-user-managed-${seeded.linkedChildTaskId}`)).toHaveCount(0);

    const localRow = children.getByTestId(`collab-child-row-${seeded.localChildTaskId}`);
    await expect(localRow).toBeVisible();
    await expect(localRow).toHaveAttribute("href", new RegExp(`/${hub.slug}/`));

    // A child from the linked project folds the slug into its id (`slug#N`),
    // and the row's tooltip names it too; a child of the hub's own project
    // names none.
    await expect(linkedRow.getByTestId(`child-project-${seeded.linkedChildTaskId}`)).toHaveText(
      seeded.targetProjectSlug,
    );
    await expect(localRow.getByTestId(`child-project-${seeded.localChildTaskId}`)).toHaveCount(0);
    await linkedRow.hover();
    const linkedTooltip = page.getByTestId(`sidebar-task-tooltip-${seeded.linkedChildTaskId}`);
    await expect(
      linkedTooltip.getByTestId(`related-task-chain-project-${seeded.linkedChildTaskId}`),
    ).toHaveText(`· ${seeded.targetProjectSlug}`, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`child-user-managed-${seeded.linkedChildTaskId}`)).toHaveText(
      "User managed",
    );
    await localRow.hover();
    const localTooltip = page.getByTestId(`sidebar-task-tooltip-${seeded.localChildTaskId}`);
    await expect(localTooltip).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(localTooltip.locator('[data-testid^="related-task-chain-project-"]')).toHaveCount(
      0,
    );
    await expect(page.getByTestId(`child-user-managed-${seeded.localChildTaskId}`)).toHaveCount(0);

    // The id truncates its slug first, at the default panel width and at its
    // narrowest: part of the slug, the whole `#N` and part of the title stay
    // visible, all inside the row's box.
    const slug = linkedRow.getByTestId(`child-project-${seeded.linkedChildTaskId}`);
    await expect(slug).toHaveAttribute("title", seeded.targetProjectSlug);
    const number = linkedRow.getByText(`#${String(seeded.linkedChildNumber)}`, { exact: true });
    const expectBothVisible = async () => {
      const rowBox = await linkedRow.boundingBox();
      const titleBox = await linkedRow.getByText(longTitle).boundingBox();
      const slugBox = await slug.boundingBox();
      const numberBox = await number.boundingBox();
      if (!rowBox || !titleBox || !slugBox || !numberBox) throw new Error("row not laid out");
      expect(titleBox.width).toBeGreaterThanOrEqual(24);
      expect(slugBox.width).toBeGreaterThanOrEqual(20);
      expect(numberBox.x).toBeGreaterThanOrEqual(slugBox.x + slugBox.width - 0.5);
      expect(titleBox.x).toBeGreaterThanOrEqual(numberBox.x + numberBox.width - 0.5);
      expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
    };
    await expectBothVisible();
    await page
      .context()
      .addCookies([
        { name: "sidebar_right_width", value: String(RIGHT_PANEL_MIN_WIDTH), url: origin },
      ]);
    await page.reload();
    await expect(linkedRow).toBeVisible({ timeout: UI_TIMEOUT });
    expect((await panel.boundingBox())?.width).toBeLessThanOrEqual(RIGHT_PANEL_MIN_WIDTH + 1);
    await expectBothVisible();

    // Each child relates to the collab. Seen from the linked project the collab
    // is in another project, so the child's setup chain names the hub; the
    // hub's own child names none.
    await gotoResolved(page, `${origin}/api/go/task/${seeded.linkedChildTaskId}`);
    await expect(
      page
        .getByTestId(`related-task-chain-${seeded.linkedChildTaskId}`)
        .getByTestId(`related-task-chain-project-${seeded.parentTaskId}`),
    ).toHaveText(`· ${hub.slug}`, { timeout: UI_TIMEOUT });
    // A short title leaves the setup line room, so the slug is shown whole.
    const hubSuffix = page
      .getByTestId(`related-task-chain-${seeded.linkedChildTaskId}`)
      .getByTestId(`related-task-chain-project-${seeded.parentTaskId}`);
    expect(await hubSuffix.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await gotoResolved(page, `${origin}/api/go/task/${seeded.localChildTaskId}`);
    const localChain = page.getByTestId(`related-task-chain-${seeded.localChildTaskId}`);
    await expect(
      localChain.getByTestId(`related-task-chain-link-${seeded.parentTaskId}`),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      localChain.getByTestId(`related-task-chain-project-${seeded.parentTaskId}`),
    ).toHaveCount(0);
    await gotoResolved(page, `${origin}/api/go/task/${seeded.parentTaskId}`);
    await expect(children.getByRole("heading", { name: "Children" })).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // The linked child's creation artifact is not repeated in the Task section.
    await expect(panel.getByText(/^Child \d+$/)).toHaveCount(1);
    await expect(panel.getByText(longTitle)).toHaveCount(1);

    // A child's lifecycle change reaches the hub's list through the child's own
    // entity frame: abandoning the linked child moves it behind the done row.
    await expect(children.getByTestId("collab-children-more")).toHaveCount(0);
    await expect(childCancellation(page)).toHaveCount(0);
    await client.task.updateStatus.mutate({
      projectId: linked.id,
      id: seeded.linkedChildTaskId,
      ...(await renderedAbandonActionCredentials(client, linked.id, seeded.linkedChildTaskId)),
    });
    await expect(children.getByTestId("collab-children-more")).toContainText("1 done", {
      timeout: UI_TIMEOUT,
    });
    await expect(linkedRow).toHaveCount(0);
    await expect(localRow).toBeVisible();

    const doneToggle = linkedBlock.getByTestId(`sidebar-done-toggle-${linked.id}`);
    await expect(doneToggle).toHaveText("1");
    await revealRowControl(
      linkedBlock.getByTestId(`sidebar-project-link-${linked.id}`),
      doneToggle,
    );
    await doneToggle.click();
    const done = linkedBlock.getByTestId(`sidebar-done-list-${linked.id}`);
    await expect(done.getByTestId(`sidebar-task-link-${doneControl.id}`)).toBeVisible();
    await expect(done.getByTestId(linkedRowId)).toHaveCount(0);

    const transition = childCancellation(page);
    await expect(transition).toContainText(longTitle);
    const updatedTitle = "Release automation title updated live";
    await client.task.update.mutate({
      projectId: linked.id,
      taskId: seeded.linkedChildTaskId,
      title: updatedTitle,
    });
    await expect(transition).toContainText(updatedTitle);

    const newSlug = `renamed-${uniqueSuffix()}`;
    await client.project.update.mutate({ id: linked.id, slug: newSlug });
    await expect(transition).toContainText(`· ${newSlug}`);
    await followChildCancellation(
      page,
      `/${seed.organizationHandle}/${newSlug}/${String(seeded.linkedChildNumber)}`,
    );
  });

  test("Quick Create stays usable while the project is read again, and keeps the brief across a blocked default", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: "defaults-" + uniqueSuffix(),
    });
    const id = project.id;
    const role = await client.role.create.mutate({
      projectId: id,
      name: "Lead",
      description: "Lead",
      systemPrompt: "Coordinate",
      agent: { type: "claude", model: "sonnet" },
    });
    if (!role) throw new Error("Missing role");
    await client.workflow.create.mutate({
      projectId: id,
      name: "Standard",
      coordinatorRoleId: role.id,
    });
    await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId: 7131,
      targetLogin: "switch",
      targetType: "Organization",
      repositorySelection: "selected",
      repositories: ["switch/first", "switch/third"],
      state: "active",
      pushReady: true,
    });
    const change = (name: string, forgeRepoId: string) =>
      client.e2e.historicalBranchFixture.mutate({
        kind: "sibling-default",
        projectId: id,
        repoUrl: "https://github.com/switch/" + name,
        forgeRepoId,
      });
    await change("first", "1");
    expect((await client.project.get.query({ id })).connection?.ready).toBe(true);
    await gotoResolved(page, projectBaseURL() + "/api/go/project/" + id);
    await suppressToastPointerEvents(page);
    await openQuickCreate(page, id);
    const code = page.getByTestId("quick-create-deliverable-code");
    await code.click();
    const editor = page.locator('[contenteditable="true"]').last();
    await editor.fill("preserved through refresh");
    const create = page.getByRole("button", { name: "Create", exact: true });
    await expect(create).toBeEnabled();
    let submits = 0;
    page.on("request", (r) => {
      if (r.url().includes("task.createQuick")) submits++;
    });
    /** Holds every `project.get` answer from the next request on, until released. */
    const holdProjectReads = async () => {
      const arrived = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const handler = async (route: Route) => {
        const path = decodeURIComponent(route.request().url().split("?")[0] ?? "");
        if (path.split("/").at(-1)?.split(",").includes("project.get")) {
          arrived.resolve(undefined);
          await release.promise;
        }
        await route.fallback();
      };
      await page.route("**/api/trpc/**", handler);
      return {
        arrived: arrived.promise,
        release: async () => {
          release.resolve(undefined);
          await unroute(page, "**/api/trpc/**", handler);
        },
      };
    };
    /** The Type row, its label, and the end its types are aligned to. */
    const typeRow = async () => {
      const types = page.getByTestId("quick-create-deliverable-toggle");
      const [row, label, offered] = await Promise.all(
        [types.locator(".."), page.getByText("Type", { exact: true }), types].map((part) =>
          part.boundingBox(),
        ),
      );
      if (!row || !label || !offered) throw new Error("Expected the Type row");
      return { row, label, y: offered.y, end: offered.x + offered.width };
    };
    const typeRowBefore = await typeRow();
    const mark = page.locator('[data-slot="control-hint-mark"]');
    await expect(mark).toBeHidden();
    const blockedRead = await holdProjectReads();
    try {
      await change("second", "3");
      await blockedRead.arrived;
      await expect(page.getByTestId("quick-create-code-blocked")).toHaveCount(0);
      await expect(code).toHaveAttribute("aria-pressed", "true");
      await expect(create).toBeEnabled();
    } finally {
      await blockedRead.release();
    }
    const reason = (await client.project.get.query({ id })).connection?.problems[0]?.message;
    if (!reason) throw new Error("Missing blocked reason");
    await expect(page.getByTestId("quick-create-code-blocked")).toHaveText([reason, reason]);
    await expect(code).toHaveCount(0);
    await expect(mark).toBeVisible();
    expect(await typeRow()).toEqual(typeRowBefore);
    await page.getByRole("group", { name: "Type", exact: true }).hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(reason);
    await change("third", "2");
    await expect(code).toHaveAttribute("aria-pressed", "true");
    await expect(create).toBeEnabled();
    await expect(editor).toContainText("preserved through refresh");
    expect(submits).toBe(0);

    const readyRead = await holdProjectReads();
    try {
      await client.project.update.mutate({ id, description: "Changed while reading" });
      await readyRead.arrived;
      const created = page.waitForResponse((r) => r.url().includes("task.createQuick"));
      await create.click();
      expect((await created).ok()).toBe(true);
      await expect(create).toHaveCount(0);
    } finally {
      await readyRead.release();
    }
    const [created, ...others] = await client.task.list.query({ projectId: id });
    expect(others).toEqual([]);
    if (!created) throw new Error("Quick create saved no task");
    expect((await client.task.get.query({ projectId: id, id: created.id }))?.brief).toBe(
      "preserved through refresh",
    );

    // Create & open from another project reaches the task under the new address
    // while the popover still shows the project as it was before the rename.
    await gotoResolved(page, projectBaseURL() + "/api/go/project/" + projectId);
    await suppressToastPointerEvents(page);
    await openQuickCreate(page, id);
    await code.click();
    await editor.fill("opened after a rename");
    const createAndOpen = page.getByRole("button", { name: "Create & open", exact: true });
    await expect(createAndOpen).toBeEnabled();
    const renamedRead = await holdProjectReads();
    try {
      const slug = "renamed-" + uniqueSuffix();
      await client.project.update.mutate({ id, slug });
      await renamedRead.arrived;
      await expect(page.getByTestId(`sidebar-project-link-${id}`)).toHaveAttribute(
        "href",
        new RegExp(`/${slug}$`),
      );
      await createAndOpen.click();
      await page.waitForURL(new RegExp(`/${slug}/${String(created.number + 1)}$`), {
        timeout: UI_TIMEOUT,
      });
    } finally {
      await renamedRead.release();
    }
    await expect(page.locator('[contenteditable="true"]').first()).toContainText(
      "opened after a rename",
    );
  });

  test("collab setup: one Subtasks row per project, each restricting only its own workflows", async ({
    page,
    browser,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const [hub, linked] = await Promise.all(
      ["setup-hub", "setup-linked"].map((prefix) =>
        client.projectRemotes.createForAccount.mutate({
          accountId: seed.organizationId,
          slug: `${prefix}-${uniqueSuffix()}`,
        }),
      ),
    );
    if (!hub || !linked) throw new Error("Failed to create collab setup projects");
    await client.project.addLink.mutate({ projectId: hub.id, targetProjectId: linked.id });
    const workflowsIn = async (projectId: string, names: string[], isCollabWorkflow = false) => {
      const role = await client.role.create.mutate({
        projectId,
        name: `Coordinator-${uniqueSuffix()}`,
        description: "Coordinates",
        systemPrompt: "You coordinate.",
        agent: { type: "claude", model: "claude" },
      });
      if (!role) throw new Error("Failed to create coordinator role");
      return Promise.all(
        names.map(async (name) => {
          const created = await client.workflow.create.mutate({
            projectId,
            name,
            coordinatorRoleId: role.id,
            isCollabWorkflow,
          });
          if (!created) throw new Error(`Failed to create workflow ${name}`);
          return created;
        }),
      );
    };
    const [collabWorkflow] = await workflowsIn(hub.id, ["Setup-Collab"], true);
    const [keepWorkflow, dropWorkflow] = await workflowsIn(hub.id, ["Hub-Keep", "Hub-Drop"]);
    const [standard, unused] = await workflowsIn(linked.id, ["Linked-Only", "Linked-Second"]);
    if (!standard || !unused) throw new Error("Missing standard workflow");
    const linkedGoal = await client.workflow.create.mutate({
      projectId: linked.id,
      name: "Linked-Goal",
      coordinatorRoleId: standard.coordinatorRoleId,
      isGoalWorkflow: true,
    });
    if (!linkedGoal) throw new Error("Missing Goal");
    const task = await client.task.create.mutate({
      projectId: linked.id,
      workflowId: standard.id,
      title: "Remote history",
      deliverable: "answer",
      slug: "history",
      content: "History",
      requirePlanApproval: false,
    });
    const pinned = await client.e2e.historicalBranchFixture.mutate({
      kind: "pin",
      projectId: linked.id,
      taskId: task.id,
      repoUrl: "https://github.com/linked/demo",
      gitProvider: "github",
      forgeRepoId: "801",
    });
    if (!pinned.remoteId) throw new Error("Missing remote");
    if (!collabWorkflow || !keepWorkflow || !dropWorkflow)
      throw new Error("Workflow fixtures missing");
    const collab = await client.task.createQuick.mutate({
      projectId: hub.id,
      workflowId: collabWorkflow.id,
      brief: `Collab setup ${uniqueSuffix()}`,
      requirePlanApproval: false,
    });

    const goalKey = linkedGoal.id + ":" + linkedGoal.coordinatorRoleId;
    const marker = { type: "claude" as const, model: "sonnet" };
    await client.task.setWorkerAgentOverrides.mutate({
      projectId: hub.id,
      taskId: collab.id,
      childPolicyKind: "collab",
      expected: {},
      overrides: { [goalKey]: marker },
    });
    await client.e2e.historicalBranchFixture.mutate({
      kind: "retire",
      projectId: linked.id,
      remoteId: pinned.remoteId,
    });
    const membership = Promise.withResolvers<undefined>();
    const arrived = Promise.withResolvers<undefined>();
    await page.route("**/api/trpc/**", async (route) => {
      const url = decodeURIComponent(route.request().url());
      if (url.includes("workflow.list") && url.includes(linked.id)) {
        arrived.resolve(undefined);
        await membership.promise;
      }
      await route.continue();
    });
    await gotoResolved(page, `${origin}/api/go/task/${collab.id}`);
    await suppressToastPointerEvents(page);
    const own = page.getByTestId("task-setup-child-workflows-trigger");
    const linkedTrigger = page.getByTestId(`task-setup-child-workflows-trigger-${linked.slug}`);
    await arrived.promise;
    await expect(page.getByText(`Subtasks · ${linked.slug}`)).toBeVisible();
    await expect(linkedTrigger).toHaveCount(0);
    membership.resolve(undefined);
    await expect(own).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(linkedTrigger).toContainText("0 of 2");
    await linkedTrigger.click();
    const choice = page.getByTestId("child-workflow-check-Linked-Only");
    await expect(choice).not.toBeChecked();
    await expect(page.getByTestId("child-workflow-check-Linked-Goal")).toHaveCount(0);
    for (const checked of [true, false]) {
      const saved = page.waitForResponse((r) => r.url().includes("task.setWorkerAgentOverrides"));
      await choice.click();
      const response = await saved;
      expect(response.ok()).toBe(true);
      const body = JSON.stringify(response.request().postDataJSON());
      expect(body).toContain('"staysRestricted":true');
      expect(body).not.toContain("wasUnrestricted");
      const snapshot = await client.task.taskMetaSlice.query({
        projectId: hub.id,
        taskId: collab.id,
      });
      const map = snapshot.task.workerAgentOverrides ?? {};
      expect(map[goalKey]).toEqual(marker);
      expect(Object.keys(map)).toHaveLength(checked ? 2 : 1);
      await expect(choice).toBeChecked({ checked });
    }
    // Keep the warm picker open. A second page has no cached choices when
    // the same reattachment arrives, and its first no-Git reply is held.
    // Share authentication, not persisted queries: a hydrated list could
    // batch the initial child lookup with the very read used as a barrier.
    const cold = await browser.newPage({
      storageState: { cookies: await page.context().cookies(), origins: [] },
    });
    const subscribed = Promise.withResolvers<undefined>();
    cold.on("websocket", (socket) => {
      if (new URL(socket.url()).pathname === "/ws/user")
        socket.on("framereceived", ({ payload }) => {
          if (payload.toString().includes("noticesChanged")) subscribed.resolve(undefined);
        });
    });
    const computed = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let reads = 0;
    await cold.route("**/api/trpc/**", async (route) => {
      const url = decodeURIComponent(route.request().url());
      if (url.includes("workflow.childConfigs") && url.includes(linked.id) && ++reads === 1) {
        const response = await route.fetch();
        expect(await response.text()).toContain("Linked-Only");
        computed.resolve(undefined);
        await release.promise;
        return route.fulfill({ response });
      }
      await route.continue();
    });
    try {
      await gotoResolved(cold, `${origin}/api/go/task/${collab.id}`);
      await computed.promise;
      await subscribed.promise;
      const flush = cold.waitForRequest((r) => r.url().includes("project.list"));
      await client.e2e.historicalBranchFixture.mutate({
        kind: "sibling-default",
        projectId: linked.id,
        repoUrl: "https://github.com/linked/demo",
        forgeRepoId: "801",
      });
      await flush;
      release.resolve(undefined);
      const restored = cold.getByTestId(`task-setup-child-workflows-trigger-${linked.slug}`);
      await expect(restored).toContainText("1 of 3");
      await restored.click();
      await expect(cold.getByTestId("child-workflow-check-Linked-Goal")).toBeChecked();
      expect(reads).toBeGreaterThanOrEqual(2);
    } finally {
      release.resolve(undefined);
      await cold.close();
    }
    await expect(page.getByTestId("child-workflow-check-Linked-Goal")).toBeChecked();
    await expect(linkedTrigger).toContainText("1 of 3");
    await page.keyboard.press("Escape");
    await client.workflow.delete.mutate({ projectId: linked.id, id: unused.id });
    await expect(linkedTrigger).toContainText("1 of 2");
    await linkedTrigger.click();
    await expect(page.getByTestId("child-workflow-check-Linked-Goal")).toBeChecked();
    await expect(page.getByTestId("child-workflow-check-Linked-Second")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByText(`Subtasks · ${linked.slug}`)).toBeVisible();
    await own.click();
    // The linked group's popover stays mounted (effort selects), hidden.
    await expect(page.getByTestId("child-workflow-check-Linked-Only")).toBeHidden();
    await page.getByTestId("child-workflow-check-Hub-Drop").click();
    await expect
      .poll(
        async () => {
          const snap = await client.task.taskMetaSlice.query({
            projectId: hub.id,
            taskId: collab.id,
          });
          const keys = Object.keys(snap.task.workerAgentOverrides ?? {});
          return {
            restricted:
              keys.includes(goalKey) && keys.some((key) => key.startsWith(keepWorkflow.id + ":")),
            drops: keys.some((key) => key.startsWith(`${dropWorkflow.id}:`)),
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ restricted: true, drops: false });
    await page.keyboard.press("Escape");
  });

  test("quick-create popover: Code filters goal workflows and creates a goal, and it lands in the Tasks pane", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    await openQuickCreate(page, projectId);

    const workflowTrigger = page.getByRole("combobox", { name: "Workflow" });
    await expect(workflowTrigger).toBeVisible({ timeout: UI_TIMEOUT });
    await workflowTrigger.click();
    await page.getByRole("option", { name: goalWorkflow.name }).click();
    await expect(workflowTrigger.getByRole("img", { name: "Goal workflow" })).toBeVisible();

    // Goals belong to Code. Other stays selectable and filters goals out.
    const other = page.getByTestId("quick-create-deliverable-answer");
    await expect(other).toBeEnabled();
    await other.click();
    await expect(workflowTrigger).toContainText(regularWorkflowName);
    await workflowTrigger.click();
    // The trigger opens a frame after mousedown, and the previous popup may
    // still be animating out: wait for the open state, or Escape lands on a
    // closed select and dismisses the popover around it.
    await expect(workflowTrigger).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("option", { name: regularWorkflowName, exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("option", { name: goalWorkflow.name })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByTestId("quick-create-deliverable-code").click();
    await workflowTrigger.click();
    await page.getByRole("option", { name: goalWorkflow.name }).click();
    await expect(workflowTrigger.getByRole("img", { name: "Goal workflow" })).toBeVisible();
    await expect(page.getByTestId("quick-create-deliverable-code")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const brief = `Goal from quick create ${uniqueSuffix()}`;
    const editor = page.locator('[contenteditable="true"]').last();
    await editor.click();
    await editor.pressSequentially(brief);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByText(/^Goal #\d+ created$/)).toBeVisible({ timeout: UI_TIMEOUT });

    let created: Awaited<ReturnType<typeof client.task.list.query>>[number] | undefined;
    await expect
      .poll(
        async () => {
          const rows = await client.task.list.query({
            projectId,
            includeArchived: true,
            kinds: ["goal"],
          });
          created = rows.find((task) => task.briefExcerpt === brief);
          return created?.id ?? null;
        },
        { timeout: UI_TIMEOUT },
      )
      .not.toBeNull();
    if (!created) throw new Error("UI-created goal was not found");
    const snapshot = await client.task.taskMetaSlice.query({ projectId, taskId: created.id });
    expect(created.kind).toBe("goal");
    const workflows = await client.workflow.list.query({ projectId });
    expect(workflows.find((w) => w.id === snapshot.task.workflowId)?.isGoalWorkflow).toBe(true);
    // And it shows up in the Tasks pane with the goal icon.
    const row = page
      .getByTestId("sidebar-tasks-pane")
      .getByTestId(`sidebar-task-link-${created.id}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row.getByTestId(`sidebar-task-goal-icon-${created.id}`)).toBeVisible();
  });
});
