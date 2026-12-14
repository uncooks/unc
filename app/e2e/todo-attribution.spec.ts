import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { todoIdFromText, createE2eMcpClient } from "./helpers/mcp";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

/**
 * Expand the transcript header's task description (collapsed by default) so the
 * todo refs embedded in the task `content` are mounted and clickable.
 */
async function revealTaskDescription(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Expand description" }).click();
}

/**
 * Covers the item-5 fix: the todo detail drawer (`todo-link-stack.tsx`) now
 * renders an "Attribution" row — "Created by" (resolved agent via `SenderTag`,
 * `agent-tag.tsx`) and "For" (agent via `SenderTag` when
 * `targetType==="agent"`, or the `targetUser` text when `targetType==="user"`).
 *
 * Reaching an *individual* todo drawer deterministically (rather than via the
 * right-sidebar Todos list, which filters out user-targeted `question` todos
 * entirely — see `app-sidebar-right.tsx`'s `filteredTodos`) uses the
 * Project-qualified todo ref handling built into `MilkdownEditor`
 * (same mechanism as every other custom protocol): a link in the task's own
 * `content` (rendered in the transcript header) opens the matching todo via
 * `openTodoLink` regardless of kind/target.
 *
 * The transcript header's task description is a collapsible block that defaults
 * to *collapsed* (`task-chat-view.tsx`'s `descOpen` = false), so the
 * `content`-embedded links are not mounted until the header's "Expand
 * description" chevron is clicked. `revealTaskDescription` does that before any
 * content-link click.
 */
test.describe("Todo drawer attribution", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let projectSlug = "";
  let taskId = "";
  let authorWireName = "";
  let targetAgentWireName = "";
  let agentTodoSeq = 0;
  let userTodoSeq = 0;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-todoattr-${unique}@example.com`,
      password: "password12345",
      handle: `pwtodoattr-${unique}`,
      organizationHandle: `todoattr-e2e-org-${unique}`,
    });
  });

  test("setup: create task, seed agents + an agent-target and a user-target todo", async ({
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

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `todo-attr-${unique}`,
    });
    if (!projectResult) throw new Error("Failed to create project");
    projectId = projectResult.id;
    projectSlug = projectResult.slug;

    const authorRole = await client.role.create.mutate({
      projectId,
      name: "Author-Role",
      description: "Creates todos",
      systemPrompt: "You create todos",
      agent: { type: "claude", model: "claude" },
    });
    if (!authorRole) throw new Error("Failed to create author role");

    const targetRole = await client.role.create.mutate({
      projectId,
      name: "Target-Role",
      description: "Receives todos",
      systemPrompt: "You receive todos",
      agent: { type: "claude", model: "claude" },
    });
    if (!targetRole) throw new Error("Failed to create target role");

    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: authorRole.id,
      roleIds: [targetRole.id],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-todoattr-${unique.slice(0, 10)}`,
      title: "Test task for todo attribution",
      // A todo ref names its task, and this is the project's first task after
      // its three onboarding Manager tasks — the same determinism the seq
      // numbers below rely on. The assertion after the create is what keeps the
      // fixture honest if that ever stops holding.
      content: `Links: [agent todo](unc://${projectSlug}/task/4/1) and [user todo](unc://${projectSlug}/task/4/2).`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: taskResult.id,
      preset: "executing",
    });
    taskId = taskResult.id;
    expect(taskResult.number).toBe(4);

    authorWireName = `author_${unique.slice(0, 8)}`;
    targetAgentWireName = `target_${unique.slice(0, 8)}`;
    const authorAgent = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: authorRole.id,
      wireName: authorWireName,
    });
    const targetAgent = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: targetRole.id,
      wireName: targetAgentWireName,
    });

    const agentTodo = await client.e2e.injectTodo.mutate({
      projectId,
      taskId,
      kind: "assignment",
      content: `Please review the [user todo](unc://${projectSlug}/task/${String(taskResult.number)}/2).`,
      createdByAgentId: authorAgent.agentId,
      targetType: "agent",
      targetAgentId: targetAgent.agentId,
    });
    agentTodoSeq = agentTodo.seq;

    const mcp = await createE2eMcpClient(origin, {
      projectId,
      task: `task_${String(taskResult.number)}`,
      sub: authorWireName,
      role: "coordinator",
      executionGeneration: 0,
    });
    const userTodo = todoIdFromText(
      await mcp.callToolText("ask_user", {
        user: seed.handle,
        questions: [{ content: "Approve this?" }],
      }),
    );
    userTodoSeq = userTodo;
    // The refs above name seqs 1 and 2. Pin them here so a numbering drift
    // fails as a numbering drift rather than as a link that matches nothing.
    expect(agentTodoSeq).toBe(1);
    expect(userTodoSeq).toBe(2);

    const snapshot = await client.task.snapshot.query({ projectId, taskId });
    if (!snapshot) throw new Error("Task snapshot missing");
    const todoSlice = await client.task.todoSlice.query({
      projectId,
      taskId,
    });
    const question = todoSlice.todos.find((todo) => todo.seq === userTodoSeq);
    expect(question).toBeDefined();
    expect(todoSlice.pendingUserQuestion?.seq).toBe(userTodoSeq);
    expect(todoSlice.pendingUserQuestion?.seq).toBe(question?.seq);
  });

  test("agent-target todo shows 'Created by' and 'For' agent wireNames", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.waitForLoadState("networkidle");
    await revealTaskDescription(page);

    await page.getByRole("link", { name: "agent todo" }).click();

    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Todo #${String(agentTodoSeq)}` });
    await expect(drawer).toBeVisible({ timeout: 3_000 });
    await expect(drawer.getByText("Created by")).toBeVisible();
    await expect(drawer.getByText(authorWireName)).toBeVisible();
    await expect(drawer.getByText("For")).toBeVisible();
    await expect(drawer.getByText(targetAgentWireName)).toBeVisible();
  });

  test("user-target todo shows 'Created by' agent and 'For' user handle", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.waitForLoadState("networkidle");
    await revealTaskDescription(page);

    await page.getByRole("link", { name: "user todo" }).click();

    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Todo #${String(userTodoSeq)}` });
    await expect(drawer).toBeVisible({ timeout: 3_000 });
    await expect(drawer.getByText("Created by")).toBeVisible();
    await expect(drawer.getByText(authorWireName)).toBeVisible();
    await expect(drawer.getByText("For")).toBeVisible();
    await expect(drawer.getByText(seed.handle)).toBeVisible();
  });

  test("custom links remain scoped and clickable inside a todo drawer", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.waitForLoadState("networkidle");
    await revealTaskDescription(page);

    await page.getByRole("link", { name: "agent todo" }).click();
    const agentDrawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Todo #${String(agentTodoSeq)}` });
    await expect(agentDrawer).toBeVisible({ timeout: 3_000 });

    await agentDrawer.getByRole("link", { name: "user todo" }).click();
    const userDrawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Todo #${String(userTodoSeq)}` });
    await expect(userDrawer).toBeVisible({ timeout: 3_000 });
    await expect(userDrawer.getByText(seed.handle)).toBeVisible();
  });

  test("custom-protocol link click opens the drawer AND cancels browser navigation", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.waitForLoadState("networkidle");

    // Capture the event even when the editor stops propagation, then inspect
    // it after the target handler has cancelled native protocol navigation.
    await page.evaluate(() => {
      const w = window as Window & { __anchorClickPrevented?: boolean };
      w.__anchorClickPrevented = undefined;
      document.addEventListener(
        "click",
        (event) => {
          const target = event.target as Element | null;
          if (target?.closest("a")) {
            queueMicrotask(() => {
              w.__anchorClickPrevented = event.defaultPrevented;
            });
          }
        },
        { capture: true },
      );
    });

    await revealTaskDescription(page);
    await page.getByRole("link", { name: "agent todo" }).click();

    // Drawer still opens exactly once (no double-open regression).
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Todo #${String(agentTodoSeq)}` });
    await expect(drawer).toBeVisible({ timeout: 3_000 });

    const prevented = await page.evaluate(
      () => (window as Window & { __anchorClickPrevented?: boolean }).__anchorClickPrevented,
    );
    expect(prevented).toBe(true);
  });
});
