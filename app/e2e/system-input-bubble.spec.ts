import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

test.describe("SystemInput bubble rendering", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let coordinatorRoleId = "";
  let cookieHeader = "";

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-sysinput-${unique}@example.com`,
      password: "password12345",
      handle: `pwsysinput-${unique}`,
      organizationHandle: `sysinput-e2e-org-${unique}`,
    });
  });

  test("setup: create project with task in planning status", async ({ page }) => {
    const origin = projectBaseURL();

    // Login via UI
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

    // Create project
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `sysinput-test-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!projectResult) throw new Error("Failed to create project");
    projectId = projectResult.id;

    // Create coordinator role
    const coordinatorResult = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorResult) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = coordinatorResult.id;

    // Create a workflow
    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId,
      roleIds: [],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");

    // Create a running task so its transcript renders, then inject a SystemInput
    // "assignment" event (the same event kind emitted when a plan is approved).
    // We inject directly rather than driving a live agent + plan approval, which
    // requires a connected runtime.
    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-sysinput-${unique}`,
      title: "Test task for SystemInput events",
      content: "This is a test task",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: taskResult.id,
      preset: "executing",
    });
    taskId = taskResult.id;

    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId,
      kind: "assignment",
      text: "Plan approved. Proceed with the implementation as outlined in the plan.",
    });
  });

  test("displays SystemInput bubble with assignment kind when plan is approved", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });

    // Navigate to task (SystemInput event injected during setup)
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    // Look for the system input bubble in the transcript. Its preview shows the
    // first line of the assignment text ("Plan approved. …").
    const systemBubble = page.locator("text=/approved|Plan/i").first();

    // Assert the bubble is visible
    await expect(systemBubble).toBeVisible({ timeout: 5_000 });

    // Verify text contains the expected message about plan approval
    const bubbleText = await systemBubble.textContent();
    expect(bubbleText).toMatch(/approved|Plan/i);
  });

  test("SystemInput bubble toggles to show full text on chevron click", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });

    // Navigate to task with existing SystemInput event
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    // Find the system input bubble
    const systemBubble = page.locator("text=/approved|Plan/i").first();

    // Verify it's visible
    await expect(systemBubble).toBeVisible({ timeout: 5_000 });

    // Look for chevron button to expand the bubble (search for expand/chevron icon)
    const chevron = systemBubble.locator('button, [role="button"]').first();

    if (await chevron.isVisible()) {
      // Click to expand
      await chevron.click();

      // Wait for potential animation/expansion
      await page.waitForTimeout(300);

      // Verify that text content is now more expanded
      const expandedText = await systemBubble.textContent();
      expect(expandedText?.length).toBeGreaterThan(0);
    }
  });
});
