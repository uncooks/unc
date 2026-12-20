import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";

const UI_TIMEOUT = 20_000;

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

/**
 * The right sidebar's plan and code-review rows.
 *
 * Each row speaks about its CURRENT target in words — `1 open`, `2 closed`,
 * `approved` — and says how many passes are still to come. There are no dots:
 * history lives in the transcript and in the plan drawer's pass chips. The
 * summary opens a findings drawer with an `All` tab across the target's passes
 * and one tab per pass; the plan drawer's chips open the same drawer on the
 * chip's pass.
 */
test.describe("Right sidebar — plans and validation passes", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let firstPlanId = "";
  let pendingPlanId = "";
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
      email: `pw-sbplans-${unique}@example.com`,
      password: "password12345",
      handle: `pwsbplans-${unique}`,
      organizationHandle: `sbplans-e2e-org-${unique}`,
    });
  });

  test("setup: a task with three plans and two code reviews", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    const projectResult = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `sidebar-plans-${unique}`,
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
    // A validator on the workflow: the rows' up-next counts come from what the
    // engine would schedule, and it schedules nothing for a task that has no
    // validator to run it.
    const validatorResult = await client.role.create.mutate({
      projectId,
      name: "Validator",
      description: "Reviews plans and code",
      systemPrompt: "Validate and report structured findings.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!validatorResult) throw new Error("Failed to create validator role");

    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [validatorResult.id],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-sbplans-${unique.slice(0, 12)}`,
      title: "Test task for sidebar plan history",
      content: "Test task content",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    taskId = taskResult.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId,
      preset: "plan_authoring",
    });

    // Plans are ordered by `createdAt`, so they must be inserted in order.
    const firstPlan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: "# Plan\n\nFirst attempt at the thing.",
      approvalStatus: "rejected",
    });
    firstPlanId = firstPlan.planId;
    await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: "# Plan\n\nSecond attempt at the thing.",
      approvalStatus: "rejected",
    });
    // Long enough to scroll past a drawer's height: the plan body holds its own
    // scroller and pins the decision row under it, and the only way to catch a
    // second scroller at the shell is a plan that overflows one.
    const pendingPlan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: `# Plan\n\nThird attempt at the thing.\n\n${Array.from(
        { length: 80 },
        (_, index) => `- Step ${String(index + 1)} of the long plan body.`,
      ).join("\n")}`,
      approvalStatus: "pending",
    });
    pendingPlanId = pendingPlan.planId;

    // Two plan-kind passes on plan 1 — the revision no other test in this file
    // touches. They are what the plan drawer's header chips are built from.
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId: firstPlanId,
      kind: "plan",
      status: "completed",
      findings: [{ severity: "MAJOR", title: "The rollback story is missing" }],
      attempt: 1,
      result: "The rollback story is missing.",
    });
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId: firstPlanId,
      kind: "plan",
      status: "completed",
      attempt: 2,
      result: "Rewritten plan holds up.",
    });
    // One pass on the pending plan — the revision the Plan row speaks about.
    // MINOR: open, so the row states it, and not blocking, so the last test can
    // still approve the plan past it.
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId: pendingPlanId,
      kind: "plan",
      status: "completed",
      findings: [{ severity: "MINOR", title: "The migration note is missing" }],
      attempt: 3,
      result: "One reversibility gap.",
    });

    // Two code-review passes: a failed review and a second pass still running.
    // A task in its plan phase cannot take a Result, so these bind to no
    // attempt — the null attempt every reader of a result pass handles — and
    // the row speaks about the newest reviewed attempt, which is that one.
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      kind: "result",
      status: "completed",
      findings: [{ severity: "BLOCKER", title: "The retry loop never terminates" }],
      attempt: 1,
      result: "The retry loop never terminates.",
    });
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      kind: "result",
      status: "running",
      attempt: 2,
      result: "Re-reviewing after the fix.",
    });
  });

  test("both rows read their current target in words, with what is still to run", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // Plan row: the pending revision's one open finding, and the one pass
    // still owed — the MAJOR left open on revision 1 is plan-kind work on this
    // task, so it re-verifies on resubmission. The row's own MINOR does not.
    // Nothing about the two rejected revisions.
    // The row ends in one status dot, so the dot's accessible name carries
    // the words.
    const planSummary = page.getByTestId("sidebar-plan-findings");
    await expect(planSummary).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(planSummary).toHaveText("");
    await expect(planSummary).toHaveAccessibleName(
      /MINOR 1 · Pending your approval · On resubmission: re-verification of 1 finding/,
    );

    // Result row — the result review is its dot: the blocker from pass 1 is
    // open on the attempt, pass 2 is running.
    const reviewSummary = page.getByTestId("sidebar-result-findings");
    await expect(reviewSummary).toBeVisible();
    await expect(reviewSummary).toHaveText("");
    await expect(reviewSummary).toHaveAccessibleName(/BLOCKER 1 · Validating/);
  });

  test("the Result row's dot opens the code review's findings with a tab per pass", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // These passes bind to no attempt, so there is no Result to host the
    // review: the dot opens the standalone review drawer, titled "Result
    // review" because this answer task's delivery code is `not_required`.
    await page.getByTestId("sidebar-result-findings").click({ timeout: UI_TIMEOUT });
    const drawer = page.getByRole("dialog", { name: "Result review" });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });

    // `All passes` is picked: the target's findings across both passes.
    const passSelect = drawer.getByTestId("findings-pass-select");
    await expect(passSelect).toHaveText(/All passes/);
    await expect(
      drawer.getByText("The retry loop never terminates", { exact: true }),
    ).toBeVisible();

    // A pass shows what that pass returned: its summary and its findings. A
    // completed pass carries no status line; the picker names it.
    await passSelect.click();
    await expect(page.getByTestId("findings-pass-2")).toBeVisible();
    await page.getByTestId("findings-pass-1").click();
    await expect(passSelect).toHaveText(/Pass 1/);
    await expect(drawer.getByText("The retry loop never terminates.")).toBeVisible();
    await passSelect.click();
    await page.getByTestId("findings-pass-2").click();
    await expect(drawer.getByText("Validation in progress…")).toBeVisible();
  });

  test("a superseded plan opens read-only through its link, with Diff as its only control", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // The transcript's plan rows link here; the sidebar no longer lists
    // revisions, so the link is the route to an older one.
    await gotoResolved(page, `${origin}/api/go/task/${taskId}?planId=${firstPlanId}`);
    await suppressToastPointerEvents(page);

    const drawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator('[data-slot="ref-header"] [data-copy-ref$="/plan/1-1"]'),
    });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByText("Rejected", { exact: true })).toBeVisible();
    await expect(drawer.getByText("First attempt at the thing.")).toBeVisible();

    // Nothing precedes plan 1-1, so there is no Diff; and no decision controls.
    await expect(drawer.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect(drawer.getByRole("button", { name: "Reject", exact: true })).toHaveCount(0);
    await expect(drawer.getByTestId("plan-approve-drawer-primary")).toHaveCount(0);
  });

  test("the plan drawer names its validation passes as chips that open their pass's tab", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}?planId=${firstPlanId}`);
    await suppressToastPointerEvents(page);

    const drawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator('[data-slot="ref-header"] [data-copy-ref$="/plan/1-1"]'),
    });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });

    // A dot here was a mark with no name, and in a read-only plan it is the
    // ONLY route to the findings. The chips say which pass and how it went.
    const chips = drawer.getByTestId(/^plan-drawer-validation-chip-/);
    await expect(chips).toHaveCount(2);
    await expect(chips.nth(0)).toHaveText("Validation 1 · Completed, 1 finding");
    await expect(chips.nth(1)).toHaveText("Validation 2 · Completed, no findings");

    await chips.nth(0).click();
    const findings = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "Plan validation" });
    await expect(findings).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(findings.getByTestId("findings-pass-select")).toHaveText(/Pass 1/);
    await expect(findings.getByText("The rollback story is missing.")).toBeVisible();
  });

  /**
   * Criterion 21, and the `?planId=` contract in the same pass.
   *
   * The plan body owns no scroller of its own: `PlanApprovalView` holds one
   * around its content and pins the decision row under it. One more scroller at
   * the shell and Approve scrolls off the bottom of a long plan, which is
   * invisible until a plan is actually longer than the drawer.
   */
  test("a long plan opened from its link keeps the decision row on screen", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // Straight to the canonical URL, with a second query key riding along: the
    // `/api/go/` hop forwards `planId` alone, and the point below is which keys
    // closing the drawer removes.
    const linked = new URL(page.url());
    linked.searchParams.set("pane", "chat");
    linked.searchParams.set("planId", pendingPlanId);
    await page.goto(linked.toString());
    await suppressToastPointerEvents(page);

    const drawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator('[data-slot="ref-header"] [data-copy-ref$="/plan/1-3"]'),
    });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByText("Step 80 of the long plan body.")).toHaveCount(1);
    const approve = drawer.getByTestId("plan-approve-drawer-primary");
    await expect(approve).toBeVisible();
    await expect(approve).toBeInViewport();

    // Closing removes the key it opened from, and nothing else.
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => new URL(page.url()).searchParams.get("planId")).toBeNull();
    expect(new URL(page.url()).searchParams.get("pane")).toBe("chat");

    // And the same link opens it again — a URL cleared on close that did not
    // re-push would leave the link dead until the reader edited it.
    await page.goto(linked.toString());
    await suppressToastPointerEvents(page);
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("task tooltip points at the numbered heading", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const heading = page.getByTestId("task-section-heading");
    await expect(heading).toHaveText(/Task #\d+/);
    await heading.hover();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await expect(tooltip).toBeVisible();
    await expect
      .poll(async () => {
        const target = await heading.boundingBox();
        const arrow = await tooltip.locator('[data-slot="tooltip-arrow"]').boundingBox();
        if (!target || !arrow) return 999;
        return Math.abs(arrow.y + arrow.height / 2 - target.y - target.height / 2);
      })
      .toBeLessThan(5);
    const target = await heading.boundingBox();
    const popup = await tooltip.boundingBox();
    expect(target).not.toBeNull();
    expect(popup).not.toBeNull();
    if (!popup || !target) throw new Error("Tooltip geometry missing");
    expect(popup.x + popup.width).toBeLessThan(target.x);
  });

  test("the Plan row's dot opens the plan's findings and leaves the plan closed", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // The label's cover spans the whole row; the dot sits above it.
    await page.getByTestId("sidebar-plan-findings").click({ timeout: UI_TIMEOUT });
    await expect(page.getByRole("dialog", { name: "Plan validation" })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("findings-pass-select")).toBeVisible();
    await expect(page.getByTestId("plan-approve-drawer-primary")).toHaveCount(0);
  });

  test("the pending plan opens from anywhere on its row and approves; the row then says so", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // Clicks the row at its icon: the whole row reads as the target, so the
    // whole row opens it.
    const planRow = page.getByTestId("sidebar-plan-row");
    const rowBox = await planRow.boundingBox({ timeout: UI_TIMEOUT });
    if (!rowBox) throw new Error("Plan row geometry missing");
    await planRow.click({ position: { x: 16, y: rowBox.height / 2 } });

    const drawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator('[data-slot="ref-header"] [data-copy-ref$="/plan/1-3"]'),
    });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByText("Pending approval", { exact: true })).toBeVisible();
    await expect(drawer.getByTestId("plan-approve-drawer-primary")).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    // The previous revision differs, so the drawer offers Old | Changes | New,
    // New is selected; the verdict row stays in every mode.
    await expect(drawer.getByRole("button", { name: "Diff" })).toHaveCount(0);
    await expect(drawer.getByRole("tablist", { name: "Content view" }).getByRole("tab")).toHaveText(
      ["Old", "Changes", "New"],
    );
    await expect(drawer.getByTestId("content-mode-new")).toHaveAttribute("aria-selected", "true");
    await drawer.getByTestId("content-mode-old").click();
    await expect(drawer.getByTestId("plan-old-body")).toContainText("Second attempt at the thing.");
    await expect(drawer.getByTestId("plan-approve-drawer-primary")).toBeVisible();
    await drawer.getByTestId("content-mode-changes").click();
    await expect(drawer.getByTestId("plan-old-body")).toHaveCount(0);
    await expect(drawer).toContainText("Third attempt at the thing.");
    await drawer.getByTestId("content-mode-new").click();

    await drawer.getByTestId("plan-approve-drawer-primary").click();
    await expect(drawer).toBeHidden({ timeout: UI_TIMEOUT });
    // The dot alone; the word lives in the accessible name.
    const approved = page.getByTestId("sidebar-plan-findings");
    await expect(approved).toHaveAccessibleName("Approved", { timeout: UI_TIMEOUT });
    await expect(approved).toHaveText("");
  });
});
