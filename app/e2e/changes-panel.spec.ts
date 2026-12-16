import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";

/**
 * Right sidebar "Changes" list (`app-sidebar-right.tsx`) — populated from
 * `WorktreeChanged` UI events via `latestWorktreeChangedFromUiEvents`. There
 * is no runtime-free public path to a dirty worktree, so this is staged
 * through the `E2E_DB`-gated `client.e2e.injectWorktreeChanged` seed
 * hook (mirrors `injectPrArtifact`), which resolves/mints the agent under the
 * task's workflow COORDINATOR role — the sidebar's `worktreeAgentId` defaults
 * to `coordinatorAgentId`, and the client fold hard-filters on that numeric
 * agent id, so an event attributed to any other agent would silently render
 * nothing.
 */
function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

test.describe("Right sidebar — Changes panel M/A/D/R badges", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let workflowId = "";
  let coordinatorRoleId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-changes-${unique}@example.com`,
      password: "password12345",
      handle: `pwchanges-${unique}`,
      organizationHandle: `changes-e2e-org-${unique}`,
    });
  });

  test("setup: create project/task, seed a WorktreeChanged event under the coordinator agent", async ({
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
    const client = createTrpcClient(origin, cookieHeader);

    const unique = uniqueSuffix();

    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `changes-test-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = coordinator.id;

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;

    const task = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `task-changes-${unique}`,
      title: "Test task for Changes panel",
      content: "Test task content",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    taskId = task.id;

    // No `agentId` override — must resolve/mint the coordinator-role agent
    // itself for the sidebar to pick the event up at all.
    const seeded = await client.e2e.injectWorktreeChanged.mutate({
      projectId,
      taskId,
      changedFiles: [
        { path: "src/e2e-added.ts", kind: "added", additions: 1, deletions: 0 },
        { path: "src/e2e-modified.ts", kind: "modified", additions: 1, deletions: 1 },
        { path: "src/e2e-deleted.ts", kind: "deleted", additions: 0, deletions: 1 },
        {
          path: "src/e2e-renamed-new.ts",
          oldPath: "src/e2e-renamed-old.ts",
          kind: "renamed",
          additions: 0,
          deletions: 0,
        },
      ],
    });
    expect(seeded.agentId).toBeGreaterThan(0);
  });

  test("Changes list renders A/M/D/R badges for added/modified/deleted/renamed files", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // Inline Changes list — visible without opening the diff drawer. The
    // heading's tooltip carries the count.
    const heading = page.getByTestId("sidebar-changes-heading");
    await expect(heading).toBeVisible({ timeout: 20_000 });
    await heading.hover();
    await expect(
      page.locator('[data-slot="tooltip-content"]').getByText("4 changed files", { exact: true }),
    ).toBeVisible();

    const rowFor = (needle: string) => page.locator("button.sb-row", { hasText: needle });

    await expect(rowFor("e2e-added.ts").locator(".chip.min")).toHaveText("A");
    await expect(rowFor("e2e-modified.ts").locator(".chip.min")).toHaveText("M");
    await expect(rowFor("e2e-deleted.ts").locator(".chip.min")).toHaveText("D");
    await expect(rowFor("e2e-renamed-new.ts").locator(".chip.min")).toHaveText("R");

    // Renamed row shows both the old and new path, not just the new path alone.
    await expect(rowFor("e2e-renamed-new.ts")).toContainText("src/e2e-renamed-old.ts");
    await expect(rowFor("e2e-renamed-new.ts")).toContainText("src/e2e-renamed-new.ts");
  });

  test("one tap on the Changes heading opens the worktree diff on touch", async ({ browser }) => {
    const origin = projectBaseURL();
    const touch = await browser.newContext({
      baseURL: origin,
      hasTouch: true,
      viewport: { width: 1280, height: 900 },
    });
    const page = await touch.newPage();
    try {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
      expect(
        await page.evaluate(() => window.matchMedia("(hover: none) and (pointer: coarse)").matches),
      ).toBe(true);
      const heading = page.getByRole("button", { name: "Changes: 4 changed files" });
      await expect(heading).toBeVisible({ timeout: 20_000 });
      await heading.tap();
      await expect(page.locator('[data-slot="drawer-content"]')).toBeVisible();
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
    } finally {
      await touch.close();
    }
  });

  test("the Git heading opens the expanded Task changes review by click and by one touch tap", async ({
    page,
    browser,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    const git = page.getByTestId("sidebar-git-heading");
    await expect(git).toBeVisible({ timeout: 20_000 });
    await git.click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await expect(drawer).toContainText("Task changes");
    await expect(
      drawer.getByRole("button", { name: "Collapse drawer", exact: true }),
    ).toBeVisible();
    // A mouse has Escape and the backdrop: no X.
    await expect(drawer.getByRole("button", { name: "Close", exact: true })).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);

    const touch = await browser.newContext({
      baseURL: origin,
      hasTouch: true,
      viewport: { width: 1280, height: 900 },
    });
    const tapped = await touch.newPage();
    try {
      await loginViaApi(tapped, { email: seed.email, password: seed.password });
      await gotoResolved(tapped, `${origin}/api/go/task/${taskId}`);
      const heading = tapped.getByTestId("sidebar-git-heading");
      await expect(heading).toBeVisible({ timeout: 20_000 });
      await heading.tap();
      const touchDrawer = tapped.locator('[data-slot="drawer-content"]');
      await expect(touchDrawer).toContainText("Task changes");
      await expect(
        touchDrawer.getByRole("button", { name: "Collapse drawer", exact: true }),
      ).toBeVisible();
      await expect(tapped.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
      // Touch has no Escape: the X shows, and one tap closes.
      await touchDrawer.getByRole("button", { name: "Close", exact: true }).tap();
      await expect(touchDrawer).toHaveCount(0);
    } finally {
      await touch.close();
    }
  });

  test("a task with nothing to review keeps the Git heading a plain title", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const client = createTrpcClient(
      origin,
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const clean = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `task-clean-${uniqueSuffix()}`,
      title: "Clean task for the Git heading",
      content: "Nothing changed yet",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: clean.id,
      preset: "executing",
    });
    await gotoResolved(page, `${origin}/api/go/task/${clean.id}`);
    await expect(page.locator("h3.sect", { hasText: /^Git$/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("sidebar-git-heading")).toHaveCount(0);
  });

  test("a merged task's commits keep the Git heading on Task changes, whatever the chat filter", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const client = createTrpcClient(
      origin,
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const merged = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `task-merged-${uniqueSuffix()}`,
      title: "Merged task for the Git heading",
      content: "Its branch is merged: nothing ahead, nothing uncommitted",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: merged.id,
      preset: "executing",
    });
    const { agentId: coordinatorId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: merged.id,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
    });
    const { agentId: workerId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: merged.id,
      roleId: coordinatorRoleId,
      wireName: "worker",
    });
    // A commit row, and neither a branch status nor a WorktreeChanged event:
    // the coordinator is not ahead and its worktree is clean.
    const message = "feat: merged change under review";
    await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId: merged.id,
      sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      branch: "unc/task-merged/coordinator",
      message,
      changedFiles: [{ path: "src/merged.ts", kind: "modified", additions: 1, deletions: 1 }],
      agentId: coordinatorId,
    });

    // The right sidebar's Git row for the commit (the chat draws its own).
    const commitRow = page.getByRole("button", { name: `Commit: ${message}`, exact: true });
    const openTaskChanges = async () => {
      const git = page.getByTestId("sidebar-git-heading");
      await expect(git).toBeVisible({ timeout: 20_000 });
      await git.click();
      const drawer = page.locator('[data-slot="drawer-content"]');
      await expect(drawer).toContainText("Task changes");
      await expect(
        drawer.getByRole("button", { name: "Collapse drawer", exact: true }),
      ).toBeVisible();
    };

    await gotoResolved(page, `${origin}/api/go/task/${merged.id}`);
    await suppressToastPointerEvents(page);
    await expect(commitRow).toBeVisible({ timeout: 20_000 });
    await openTaskChanges();

    // Filtered to the worker, the coordinator's commit row leaves the list;
    // the Task review is the coordinator's and stays reachable.
    await gotoResolved(page, `${origin}/api/go/task/${merged.id}`);
    await suppressToastPointerEvents(page);
    await expect(commitRow).toBeVisible({ timeout: 20_000 });
    await page
      .getByTestId(`sidebar-agent-row-${String(workerId)}`)
      .locator(".agent-chip")
      .click();
    await expect(commitRow).toHaveCount(0);
    await openTaskChanges();
  });
});
