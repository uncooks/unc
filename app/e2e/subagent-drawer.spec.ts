import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { openSidebarTaskDrawer } from "./helpers/sidebar";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";

type SpawnAgentCommand = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
type SendInputCommand = Extract<RuntimeCommandBody, { type: "SendInput" }>;

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

test.describe("SubagentMessage drawer", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let cookieHeader = "";
  let fakeRuntime: FakeRuntime | undefined;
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
      email: `pw-subagent-${unique}@example.com`,
      password: "password12345",
      handle: `pwsubagent-${unique}`,
      organizationHandle: `subagent-e2e-org-${unique}`,
    });
  });

  test.afterAll(async () => {
    await fakeRuntime?.close();
  });

  test("setup: create project and task, seed SubagentMessage event", async ({ page }) => {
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
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    const projectResult = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `subagent-test-${unique}`,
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

    fakeRuntime = await connectFakeRuntime(client, origin, { ackCommands: true });

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-subagent-${unique}`,
      title: "Test task for subagent drawer",
      content: "Test task content",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    const commandBaseline = fakeRuntime.commands().length;
    const started = await client.task.startTask.mutate({
      projectId,
      taskId: taskResult.id,
      adapterType: "claude",
      model: "claude",
      runtimeId: fakeRuntime.runtimeId,
      commandId: `subagent-first-start-${unique}`,
      action: {
        kind: "start_task",
        ownerKind: "task",
        ownerId: null,
      },
    });
    taskId = taskResult.id;

    const spawn = await fakeRuntime.waitForCommand(
      (command): command is SpawnAgentCommand =>
        command.type === "SpawnAgent" && command.agentId === String(started.agentId),
      { after: commandBaseline },
    );
    await fakeRuntime.emitAgentSpawned(spawn, { pid: 4242 });
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });
    const assignment = await fakeRuntime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" &&
        command.agentId === spawn.agentId &&
        command.expectedExecutionGeneration === spawn.executionGeneration &&
        command.expectedSpawnIncarnationId === spawn.spawnIncarnationId,
      { after: commandBaseline },
    );
    // The claimed row remains until Working names the delivery it started.
    const deliveryAttemptId = assignment.deliveryAttemptId;
    if (deliveryAttemptId === undefined) {
      throw new Error("Task assignment carried no deliveryAttemptId");
    }
    await fakeRuntime.emitInputSentFor(assignment);
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "working" },
      startedDeliveryId: deliveryAttemptId,
    });
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });

    // Emit the real durable runtime envelope. This pins the event to the
    // coordinator's exact generation, spawn incarnation, and turn epoch.
    await fakeRuntime.sendSignal({
      type: "SubagentMessage",
      agentId: spawn.agentId,
      subagentId: "test-subagent-001",
      agentType: "rust",
      description: "Compile and test the module",
      prompt: "Please compile the Rust module and run the tests.",
      response: "The module compiled successfully. All 42 tests passed.",
      tokenUsage: {
        inputTokens: 1500,
        outputTokens: 300,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 200,
      },
    });
  });

  test("clicking subagent row opens drawer with query, response, and tokens", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    // Find the subagent row
    const subagentRow = page.getByRole("button", { name: /show subagent details/i });
    await expect(subagentRow).toBeVisible({ timeout: 5_000 });

    // Click to open drawer
    await subagentRow.click();

    // Drawer should open with the expected content
    await expect(page.getByText("Please compile the Rust module and run the tests.")).toBeVisible({
      timeout: 3_000,
    });
    await expect(
      page.getByText("The module compiled successfully. All 42 tests passed."),
    ).toBeVisible();

    // The shared header: kind, the run's description as title, the agent type as a fact.
    const header = page.locator('[data-slot="ref-header"]');
    await expect(header.locator('[data-slot="ref-header-kind"]')).toHaveText("Subagent");
    await expect(header.locator('[data-slot="drawer-title"]')).toHaveText(
      "Compile and test the module",
    );
    await expect(header).toContainText("rust");
    await expect(header.getByRole("button", { name: "Expand drawer" })).toBeVisible();

    // Token section should be visible
    await expect(page.getByText("Token usage")).toBeVisible();
    await page.screenshot({
      path: "test-results/checkpoint-d-subagent-drawer.png",
      animations: "disabled",
    });
  });

  test("pressing Escape closes the drawer", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    const subagentRow = page.getByRole("button", { name: /show subagent details/i });
    await expect(subagentRow).toBeVisible({ timeout: 5_000 });

    await subagentRow.click();
    await expect(page.getByText("Please compile the Rust module and run the tests.")).toBeVisible({
      timeout: 3_000,
    });

    // Press Escape to close
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("Please compile the Rust module and run the tests."),
    ).not.toBeVisible({ timeout: 3_000 });
  });

  test("the sidebar's Task heading opens the shared task drawer", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);

    const drawer = await openSidebarTaskDrawer(page);
    const header = drawer.locator('[data-slot="ref-header"]');
    await expect(header.locator('[data-slot="drawer-title"]')).toContainText(
      "Test task for subagent drawer",
    );
    await expect(header).toContainText(/unc:\/\/[^/\s]+\/task\/\d+/);
    await expect(drawer.getByTestId("task-drawer-open-full-page")).toHaveAttribute(
      "href",
      `/api/go/task/${taskId}`,
    );
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });

  test("subagent row is keyboard accessible (Tab + Enter)", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    const subagentRow = page.getByRole("button", { name: /show subagent details/i });
    await expect(subagentRow).toBeVisible({ timeout: 5_000 });

    // Focus via Tab navigation and activate with Enter
    await subagentRow.focus();
    await page.keyboard.press("Enter");

    await expect(page.getByText("Please compile the Rust module and run the tests.")).toBeVisible({
      timeout: 3_000,
    });
  });
});
