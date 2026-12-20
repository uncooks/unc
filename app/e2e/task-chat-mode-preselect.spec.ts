import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

/**
 * Coordinator chat mode (the default) filters a task's chat to its coordinator
 * on every arrival, including a client-side return to a task whose events are
 * already cached. The cached path restores the transcript synchronously, which
 * is where a deferred filter reset could land after the coordinator selection.
 */
test.describe("Task chat mode preselect", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let taskAId = "";
  let taskBId = "";

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  async function expectCoordinatorSelected(page: Page, title: string): Promise<void> {
    await expect(page.getByLabel("Task title")).toHaveValue(title, { timeout: 15_000 });
    const selected = page.locator(".agent-chip.sel");
    await expect(selected).toHaveCount(1, { timeout: 15_000 });
    await expect(selected).toContainText(/coordinator/i);
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-chatmode-${unique}@example.com`,
      password: "password12345",
      handle: `pwchatmode-${unique}`,
      organizationHandle: `chatmode-e2e-org-${unique}`,
    });
  });

  test("setup: project, workflow and two tasks with coordinators", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `chat-mode-${uniqueSuffix()}`,
    });
    if (!project) throw new Error("Failed to create project");
    const projectId = project.id;

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    const workflowId = workflow.id;
    const coordinatorRoleId = role.id;

    async function seedTask(title: string): Promise<string> {
      const task = await client.task.create.mutate({
        projectId,
        workflowId,
        slug: `chatmode-${uniqueSuffix()}`,
        title,
        content: title,
        deliverable: "answer",
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "executing",
      });
      await client.e2e.injectAgent.mutate({
        projectId,
        taskId: task.id,
        roleId: coordinatorRoleId,
        wireName: "coordinator",
        state: "unknown",
      });
      return task.id;
    }

    taskAId = await seedTask("Chat mode A");
    taskBId = await seedTask("Chat mode B");
  });

  test("returning to a cached task selects its coordinator again", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expectCoordinatorSelected(page, "Chat mode A");

    await page.getByTestId(`sidebar-task-link-${taskBId}`).first().click();
    await expectCoordinatorSelected(page, "Chat mode B");

    // Task A's events are in the in-memory cache now, so this arrival takes
    // the synchronous restore path.
    await page.getByTestId(`sidebar-task-link-${taskAId}`).first().click();
    await expectCoordinatorSelected(page, "Chat mode A");
  });
});
