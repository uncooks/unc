import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

/**
 * The per-agent actions menu in the right sidebar's agent rows.
 *
 * Every control an agent has now lives behind one `⋯` trigger, so this spec
 * covers the thing that consolidation put at risk: GATING. A row must offer only
 * the actions that agent can actually take, and the previous shape made that
 * self-evident (a Start button only rendered for a stopped agent). Behind a menu
 * it is invisible until opened, which is exactly where a regression would hide.
 *
 * The fake runtime is load-bearing twice over. `socketConnected` is an in-process
 * map of open sockets, not a DB column, so a live-agent row is unreachable
 * without a real handshake; and `Compact` awaits a `commandAck` with a 30s
 * timeout, so an inert socket would stall the request past any Playwright budget.
 */
test.describe("Agent actions menu", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";
  let coordinatorRoleId = "";
  let fakeRuntime: FakeRuntime | undefined;

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  /** A running task with one coordinator agent in the requested state. */
  async function seedTask(opts: { title: string; state: "idle" | "unknown" }) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `agentmenu-${uniqueSuffix()}`,
      title: opts.title,
      content: opts.title,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
      state: opts.state,
      ...(fakeRuntime ? { runtimeId: fakeRuntime.runtimeId } : {}),
      // A live process is what every CLI-facing action gates on; an `unknown`
      // agent has none, which is what makes Start its only offer.
      ...(opts.state === "idle" ? { pid: 4242 } : {}),
    });
    return { taskId: task.id, agentId };
  }

  /** Open the agent row's `⋯` menu and return its item labels, in order. */
  async function openAgentMenu(page: Page): Promise<string[]> {
    await page.getByRole("button", { name: "Agent actions" }).first().click();
    const items = page.getByRole("menuitem");
    await expect(items.first()).toBeVisible();
    return items.allInnerTexts();
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-agentmenu-${unique}@example.com`,
      password: "password12345",
      handle: `pwagentmenu-${unique}`,
      organizationHandle: `agentmenu-e2e-org-${unique}`,
    });
  });

  test.afterAll(async () => {
    await fakeRuntime?.close();
  });

  test("setup: project, workflow, and a command-acking runtime", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `agent-menu-${uniqueSuffix()}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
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
    if (!role) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = role.id;

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;

    fakeRuntime = await connectFakeRuntime(client, origin, { ackCommands: true });
    expect(fakeRuntime.runtimeId).toBeTruthy();
  });

  test("a live Claude agent offers terminal, session download, compaction and stop — but not start", async ({
    page,
  }) => {
    const { taskId } = await seedTask({ title: "Live agent", state: "idle" });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    // The first task page of the suite compiles its route in the dev server, which
    // can outlast the default 5s.
    await expect(page.getByLabel("Task title")).toHaveValue("Live agent", { timeout: 30_000 });

    const labels = await openAgentMenu(page);
    expect(labels).toContain("Open terminal");
    expect(labels).toContain("Download session");
    expect(labels).toContain("Compact");
    expect(labels).toContain("Stop agent");
    // Export is offered for every agent, whatever its adapter: the server
    // always produces a ZIP, falling back to an events-only one when the
    // runtime is gone (`agent-actions-menu.tsx`). A running agent still has
    // nothing to start.
    expect(labels).not.toContain("Start agent");
  });

  test("a stopped agent offers start, and can still be exported", async ({ page }) => {
    const { taskId } = await seedTask({ title: "Stopped agent", state: "unknown" });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await expect(page.getByLabel("Task title")).toHaveValue("Stopped agent");

    // Nothing to interrupt and no terminal to attach to, so the live-only
    // actions are gone. Export stays: a finished or crashed agent is the case
    // it exists for, and the server falls back to an events-only ZIP when the
    // runtime is no longer there to answer.
    expect(await openAgentMenu(page)).toEqual(["Download session", "Start agent"]);
  });

  test("Compact reaches the runtime as a CompactAgent command", async ({ page }) => {
    const { taskId, agentId } = await seedTask({ title: "Compactable agent", state: "idle" });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await expect(page.getByLabel("Task title")).toHaveValue("Compactable agent");

    const before = fakeRuntime?.commands().length ?? 0;
    await openAgentMenu(page);
    await page.getByRole("menuitem", { name: "Compact" }).click();

    const command = await fakeRuntime?.waitForCommand(
      (c): c is Extract<typeof c, { type: "CompactAgent" }> => c.type === "CompactAgent",
      { after: before },
    );
    expect(command?.agentId).toBe(String(agentId));
  });
});
