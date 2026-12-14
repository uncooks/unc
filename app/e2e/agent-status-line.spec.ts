import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";

/**
 * The chat transcript's agent status line, driven by REAL runtime signals.
 *
 * The status line folds `AgentStateChanged` off the `/ws/ui` event stream
 * (`latestAgentStateFromUiEvents` for the state word,
 * `latestWorkingActivityFromUiEvents` for the detail row and the elapsed
 * counter's anchor). When the signal handler stopped writing that UI row —
 * journaling a lifecycle fact instead, which `/ws/ui` drops by design — the
 * whole block went blank in production and nothing failed: there was no e2e
 * coverage of this surface at any level, and every unit test builds wire events
 * by hand.
 *
 * So this spec deliberately seeds NOTHING through an injection hook. The agent
 * row is real, the socket is real, and the state arrives the way a runtime
 * sends it. That is the only shape of test that can catch this class of bug.
 */
function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

test.describe("Chat transcript — agent status line from runtime signals", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let runtime: FakeRuntime;
  let taskId = "";
  let coordinatorAgentId = 0;

  test.beforeAll(async ({ request, browser }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-statusline-${unique}@example.com`,
      password: "password12345",
      handle: `pwstatus-${unique}`,
      organizationHandle: `statusline-e2e-org-${unique}`,
    });

    const origin = projectBaseURL();
    const context = await browser.newContext({ baseURL: origin });
    const page = await context.newPage();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await context.cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `statusline-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");

    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `task-statusline-${unique}`,
      title: "Status line from runtime signals",
      content: "Test task content",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: task.id,
      preset: "executing",
    });
    taskId = task.id;

    runtime = await connectFakeRuntime(client, origin, {
      name: `statusline-rt-${unique}`,
      ackCommands: true,
    });

    // `wireName: "coordinator"` is load-bearing: the status line follows the
    // task's coordinator, resolved by `(task_id, wire_name)`, and an agent under
    // any other wire name renders an empty block with no error.
    const turnIncarnationId = crypto.randomUUID();
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId: project.id,
      taskId: task.id,
      roleId: role.id,
      wireName: "coordinator",
      state: "idle",
      runtimeId: runtime.runtimeId,
      pid: 4242,
      turnIncarnationId,
      seedLifecycle: true,
    });
    coordinatorAgentId = coordinator.agentId;
    runtime.rememberAgentIdentity(String(coordinator.agentId), {
      executionGeneration: 0,
      spawnIncarnationId: turnIncarnationId,
      turnEpoch: 0,
    });
    await context.close();
  });

  test.afterAll(async () => {
    await runtime.close();
  });

  test("a working signal renders the state, the activity, and the elapsed counter", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    await runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(coordinatorAgentId),
      state: { newState: "working", activity: { type: "tool_call", detail: "Read" } },
    });

    // The state word and the detail row are two different folds over the same
    // event, so assert both — the block rendering with an empty second line is
    // exactly what the regression looked like.
    await expect(page.getByText("Working", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Tool · Read", { exact: true })).toBeVisible({ timeout: 20_000 });

    // The counter is hidden below 5s by design (`ELAPSED_VISIBLE_AFTER_MS`), so
    // this waits it out rather than polling for it immediately. It is the one
    // part of the block that proves `since` was carried, and `since` comes from
    // the event row's `createdAt` — nowhere else.
    await expect(page.getByText(/^\d+s$/)).toBeVisible({ timeout: 20_000 });
  });

  test("a following idle signal clears the working block", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByText("Working", { exact: true })).toBeVisible({ timeout: 20_000 });
    const statusLine = page.getByTestId("agent-status-line");
    const workingHeight = (await statusLine.boundingBox())?.height;

    await runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(coordinatorAgentId),
      state: { newState: "idle" },
    });

    await expect(page.getByText("Ready", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Tool · Read", { exact: true })).toHaveCount(0);
    // The block is always two rows, so leaving work never shifts the transcript.
    await expect(statusLine.getByTestId("status-line-placeholder")).toHaveCount(1);
    expect(workingHeight).toBeGreaterThan(0);
    expect((await statusLine.boundingBox())?.height).toBe(workingHeight);
  });

  // A live retraction keeps the finished tool's label for
  // WORKING_ACTIVITY_HOLD_MS (3s), so quick sequential calls read as one steady
  // row. The page clock is paused and stepped, so no assertion races a real timer.
  test("a finished tool keeps its label for three seconds, then the stub takes over", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await page.clock.install();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByText("Ready", { exact: true })).toBeVisible({ timeout: 20_000 });

    await runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(coordinatorAgentId),
      state: { newState: "working", activity: { type: "tool_call", detail: "Read" } },
    });
    const detail = page.getByTestId("working-detail");
    await expect(detail).toHaveText(/^Tool · Read/, { timeout: 20_000 });

    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    await runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(coordinatorAgentId),
      state: { newState: "working" },
    });
    // The UI event buffer flushes on a timer, so step the paused clock in small
    // increments until the retraction lands; the hold is 60 steps long.
    await expect
      .poll(
        async () => {
          await page.clock.runFor(50);
          return detail.getAttribute("data-held");
        },
        { timeout: 20_000 },
      )
      .toBe("true");
    await expect(detail).toHaveText(/^Tool · Read/);

    await page.clock.runFor(3_000);
    await expect(detail).not.toHaveAttribute("data-held", "true");
    await expect(detail).toHaveText(/^Unc\w+…/);

    // History that was already received on load never holds.
    await page.clock.resume();
    await page.reload();
    await expect(page.getByTestId("working-detail")).toHaveText(/^Unc\w+…/, {
      timeout: 20_000,
    });
    await expect(page.getByTestId("working-detail")).not.toHaveAttribute("data-held", "true");
  });
});
