import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { expectStablePopupHover, expectJoinedSaveFeedback } from "./helpers/popup-hover";

/**
 * Starting a validation pass by hand, from the plan review view.
 *
 * The point of this spec is the CLICK, not the button's presence: it drives the
 * real `task.requestValidation` path (rendered witness → `request_plan_validation`
 * → a `running` pass bound to the exact plan) from all three states a plan can
 * be in when nobody is validating it — never validated, validated once,
 * validation errored. Each of those has to lead somewhere, or a plan that has
 * already had a pass can still request another review.
 *
 * Setup pins the user's preferred validation effort to `off`, so `task.create`
 * leaves every task here at effort `off`, whose budget is zero. So each pass
 * these tests start is out of budget by definition — the dial gates the
 * automatic kicks, never a request someone made deliberately.
 *
 * The validator agent is injected `idle` with no runtime binding on purpose:
 * `drainPendingInputsForAgent` needs a connected runtime AND a turn incarnation
 * to send, and without them the assignment simply stays queued in
 * `pendingAgentInputs`. That is a queue, not a dispatch failure, so the pass
 * stays `running` and nothing here depends on a live agent answering.
 */
test.describe("Manual validation", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";
  let validatorRoleId = "";
  let coordinatorRoleId = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  /** A finite task holding a pending plan, with a validator to hand it to. */
  async function seedPlanTask(title: string) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `plan-${uniqueSuffix()}`,
      title,
      content: "Validate this plan on demand",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    // Also installs the coordinator agent, which is the witness's other half.
    const { planId } = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: task.id,
      content: "# Plan\n\nDo the thing, then the other thing.",
    });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: validatorRoleId,
      wireName: "validator",
      state: "idle",
    });
    return { taskId: task.id, planId };
  }

  /** A finite task holding a submitted Result, with a validator to hand it to. */
  async function seedResultTask(title: string, summary: string) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `result-${uniqueSuffix()}`,
      title,
      content: "Validate this Result on demand",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
      state: "working",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: task.id,
      coordinatorAgentId: coordinator.agentId,
      commandId: `result-${uniqueSuffix()}`,
      summary,
    });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: validatorRoleId,
      wireName: "validator",
      state: "idle",
    });
    return { taskId: task.id };
  }

  async function planPasses(taskId: string) {
    const snapshot = await client.task.validationSlice.query({ projectId, taskId });
    return snapshot.validations.filter((v) => v.kind === "plan");
  }

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-manualval-${unique}@example.com`,
      password: "password12345",
      handle: `pwmanualval-${unique}`,
      organizationHandle: `manual-val-e2e-org-${unique}`,
    });
  });

  test("setup: project, coordinator + validator roles, workflow", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    // `task.create` copies the preferred effort onto validatable tasks; pin it off.
    await client.user.updateUiPrefs.mutate({ validationEffort: "off" });

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `manual-validation-${uniqueSuffix()}`,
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

    const validator = await client.role.create.mutate({
      projectId,
      name: "Validator",
      description: "Reviews plans",
      systemPrompt: "Validate the plan and report structured findings.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!validator) throw new Error("Failed to create validator role");
    validatorRoleId = validator.id;

    // A second validator role in the SAME project, deliberately left out of the
    // workflow below. Legal (the at-most-one rule is per workflow) and common:
    // one validator role per stack, plus whatever a goal workflow carries. The
    // browser's `snapshot.roles` is project-wide, so a witness that counted
    // validator ROLES would find two here and refuse every click in this spec.
    const spareValidator = await client.role.create.mutate({
      projectId,
      name: "Spare-Validator",
      description: "Reviews plans for another workflow",
      systemPrompt: "Validate the plan and report structured findings.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!spareValidator) throw new Error("Failed to create the spare validator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinator.id,
      roleIds: [validator.id],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;
  });

  test("starts the first pass on a plan nobody has validated", async ({ page }) => {
    const { taskId, planId } = await seedPlanTask("Plan awaiting its first pass");

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    const validate = page.getByTestId("plan-validate");
    // Budget zero, so the hint drops the "of M" half.
    await expect(validate).toHaveText(/Validate plan \(pass 1\)/);
    await validate.click();

    const validation = page.getByTestId("validation-row");
    await expect(validation).toBeVisible({ timeout: 10_000 });
    await expect(validation).toHaveText(/^validator\s*is reviewing the plan\s*· pass 1$/);
    const passes = await planPasses(taskId);
    expect(passes).toHaveLength(1);
    expect(passes[0]).toMatchObject({ attempt: 1, status: "running", planId });
  });

  test("runs another pass after one completed, keeping the earlier findings", async ({ page }) => {
    const { taskId, planId } = await seedPlanTask("Plan already validated once");
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId,
      kind: "plan",
      result: "No blocking issues found.",
    });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    await expect(page.getByRole("button", { name: "✓ View findings" })).toBeVisible();
    await page.getByTestId("plan-validate-again").click();

    const validation = page.locator(
      '[data-testid="validation-row"][data-validation-status="started"]',
    );
    await expect(validation).toBeVisible({ timeout: 10_000 });
    await expect(validation).toHaveText(/^validator\s*is reviewing the plan\s*· pass 2$/);
    const passes = await planPasses(taskId);
    expect(passes).toHaveLength(2);
    expect(passes.map((v) => v.attempt).sort()).toEqual([1, 2]);
    expect(passes.find((v) => v.attempt === 2)).toMatchObject({ status: "running", planId });
    // The completed pass is still there to open — a re-run adds a pass, it does
    // not replace the findings the user was reading.
    const completed = passes.find((v) => v.attempt === 1);
    expect(completed).toMatchObject({ status: "completed" });
  });

  test("Result SplitButton menu attaches to the whole control, keeps native highlights and save paint, and lets the primary through", async ({
    page,
  }) => {
    const { taskId } = await seedResultTask(
      "Result with joined actions",
      "Two native review actions.",
    );
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByTestId("result-card")).toContainText("Ready for review");
    const chevron = page.getByTestId("result-review-open-chevron");
    const primary = page.getByTestId("result-review-open-primary");
    const group = page.locator("[data-split-button]").filter({ has: chevron });
    const selector = '[data-slot="dropdown-menu-content"][data-open]';
    await expectStablePopupHover(chevron, selector, {
      rows: ["status-result-accept", "status-validate-code"],
      anchor: group,
    });
    await expectJoinedSaveFeedback(chevron, selector);

    // With the menu open, a real press on the primary closes the menu and
    // opens the Result drawer, once.
    await chevron.click();
    const menu = page.locator(selector);
    await expect(menu).toBeVisible();
    await expect(primary).toBeVisible();
    await primary.click();
    await expect(menu).toHaveCount(0);
    const drawer = page.locator('[data-slot="drawer-content"]');
    await expect(drawer).toHaveCount(1, { timeout: 10_000 });
    await expect(drawer).toBeVisible();
  });

  test("a member cancelling a Result pass leaves the card awaiting review, not failed", async ({
    page,
  }) => {
    const summary = "The answer is ready; its validation gets cancelled.";
    const { taskId } = await seedResultTask("Result whose validation is cancelled", summary);

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    const card = page.getByTestId("result-card").filter({ hasText: summary });
    await expect(card).toContainText("Ready for review");
    await page.getByTestId("result-review-open-chevron").click();
    await page.getByTestId("status-validate-code").click();
    await expect
      .poll(async () => {
        const slice = await client.task.validationSlice.query({ projectId, taskId });
        return slice.validations.filter((v) => v.kind === "result").map((v) => v.status);
      })
      .toEqual(["running"]);
    await expect(card).not.toContainText("Ready for review");

    await page.getByTestId("result-review-open-chevron").click();
    await page.getByTestId("status-cancel-result-validation").click();
    // The same card, without navigation, reads as awaiting the member's review.
    await expect(card).toContainText("Ready for review");
    await expect(card).toHaveClass(/\bis-attention\b/);
    await expect(card).not.toHaveClass(/\bis-error\b/);
  });

  test("retries after a pass errored", async ({ page }) => {
    const { taskId, planId } = await seedPlanTask("Plan whose validation errored");
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId,
      planId,
      kind: "plan",
      status: "errored",
      result: "The validator died mid-pass.",
    });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    const retry = page.getByTestId("plan-validate");
    await expect(retry).toHaveText(/Validation failed/);
    await retry.click();

    const validation = page.locator(
      '[data-testid="validation-row"][data-validation-status="started"]',
    );
    await expect(validation).toBeVisible({ timeout: 10_000 });
    await expect(validation).toHaveText(/^validator\s*is reviewing the plan\s*· pass 2$/);
    const passes = await planPasses(taskId);
    expect(passes.find((v) => v.attempt === 2)).toMatchObject({ status: "running", planId });
  });
});
