import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

/**
 * Covers the item-2 fix: the validation-results drawer (opened via the
 * "✓ Validated" button once a plan validation pass completes) was converted
 * from `Sheet` to the shared `Drawer`/`DrawerContent` primitive
 * (`components/ui/drawer.tsx`), so it now gets the standard right-drawer
 * width and the Maximize2/Minimize2 expand/collapse toggle baked into
 * `DrawerContent` itself (same as every other Drawer-based surface, e.g.
 * `diff-drawer-stack.tsx`).
 */
test.describe("Validation-results drawer", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let planId = "";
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
      email: `pw-validation-${unique}@example.com`,
      password: "password12345",
      handle: `pwvalidation-${unique}`,
      organizationHandle: `validation-e2e-org-${unique}`,
    });
  });

  test("setup: create task with a pending plan + a completed plan validation", async ({ page }) => {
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

    const projectResult = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `validation-drawer-${unique}`,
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

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-validation-${unique.slice(0, 12)}`,
      title: "Test task for validation drawer",
      content: "Test task content",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: taskResult.id,
      preset: "plan_authoring",
    });
    taskId = taskResult.id;

    const pendingPlan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: "# Plan\n\nDo the validated thing.",
    });
    planId = pendingPlan.planId;

    // Defaults to a completed, verdict-less, attempt-1 PLAN pass bound to the
    // plan — exactly the state a live validator's `complete_validation` produces.
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId,
      result: "No blocking issues found. Ship it.",
    });
  });

  test("opens at the standard drawer width and the expand/collapse toggle works", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.waitForLoadState("networkidle");

    // Collapse the plan-pending-review panel to reveal the collapsed bar with
    // the "✓ Validated" button.
    await page.getByRole("button", { name: "Collapse" }).click();

    const validatedButton = page.getByRole("button", { name: "✓ Validated" });
    await expect(validatedButton).toBeVisible({ timeout: 5_000 });
    await validatedButton.click();

    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "Plan validation" });
    await expect(drawer).toBeVisible({ timeout: 3_000 });
    await expect(drawer.getByText("Plan validation")).toBeVisible();
    await expect(drawer.getByText("No blocking issues found. Ship it.")).toBeVisible();

    // Standard (collapsed) right-drawer width: well short of the viewport,
    // but a substantial fraction of it (lg:max-w-[50vw] at desktop widths).
    const collapsedBox = await drawer.boundingBox();
    expect(collapsedBox).not.toBeNull();
    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    if (collapsedBox && viewport) {
      expect(collapsedBox.width).toBeLessThan(viewport.width * 0.85);
      expect(collapsedBox.width).toBeGreaterThan(viewport.width * 0.25);
    }

    // Expand toggle: Maximize2 → Minimize2, drawer widens toward 95vw.
    const expandButton = drawer.getByRole("button", { name: "Expand drawer" });
    await expect(expandButton).toBeVisible();
    await expandButton.click();

    const collapseButton = drawer.getByRole("button", { name: "Collapse drawer" });
    await expect(collapseButton).toBeVisible();

    const expandedBox = await drawer.boundingBox();
    expect(expandedBox).not.toBeNull();
    if (collapsedBox && expandedBox) {
      expect(expandedBox.width).toBeGreaterThan(collapsedBox.width);
    }

    // Collapse back down.
    await collapseButton.click();
    await expect(drawer.getByRole("button", { name: "Expand drawer" })).toBeVisible();
    const recollapsedBox = await drawer.boundingBox();
    expect(recollapsedBox).not.toBeNull();
    if (collapsedBox && recollapsedBox) {
      expect(Math.abs(recollapsedBox.width - collapsedBox.width)).toBeLessThan(2);
    }
  });
});
