import { expect, test, type Page } from "@playwright/test";

import { captureBackgroundErrors } from "./helpers/background-errors";
import { loginViaApi } from "./helpers/login";
import { createE2eMcpClient } from "./helpers/mcp";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";

const UI_TIMEOUT = 20_000;

test.describe("Live validation projections", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";
  let coordinatorRoleId = "";
  let validatorRoleId = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  function baseURL(): string {
    const value = test.info().project.use.baseURL;
    if (!value) throw new Error("Playwright baseURL is not set");
    return value;
  }

  function suffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  async function openTask(page: Page, taskId: string) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
  }

  async function createAgents(taskId: string) {
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
    });
    const validator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: validatorRoleId,
      wireName: "validator",
    });
    return { coordinatorAgentId: coordinator.agentId, validatorAgentId: validator.agentId };
  }

  async function createPlanTask(title: string) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `validation-plan-${suffix()}`,
      title,
      content: "Review this plan through the live validation channel.",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    const agents = await createAgents(task.id);
    const plan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: task.id,
      content: `# ${title}\n\nCarry out the reviewed work.`,
    });
    return { task, planId: plan.planId, ...agents };
  }

  async function requestPlanValidation(input: {
    taskId: string;
    planId: string;
    coordinatorAgentId: number;
    validatorAgentId: number;
  }) {
    return client.task.requestValidation.mutate({
      projectId,
      taskId: input.taskId,
      kind: "plan",
      request: {
        target: { kind: "plan", planId: input.planId },
        coordinator: { id: input.coordinatorAgentId, executionGeneration: 0 },
        validatorRoleId,
      },
      commandId: `request-plan-validation-${suffix()}`,
    });
  }

  async function validatorMcp(taskNumber: number) {
    return createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(taskNumber)}`,
      sub: "validator",
      role: "worker",
      executionGeneration: 0,
    });
  }

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ browser, request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${suffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-validation-live-${unique}@example.com`,
      password: "password12345",
      handle: `pwvalidationlive${unique.slice(0, 7)}`,
      organizationHandle: `validation-live-${unique}`,
    });

    const context = await browser.newContext();
    const page = await context.newPage();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: baseURL() },
    });
    const cookies = await context.cookies();
    client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `validation-live-${unique}`,
    });
    projectId = project.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates validation fixtures",
      systemPrompt: "Coordinate the task.",
      agent: { type: "claude", model: "claude" },
    });
    const validator = await client.role.create.mutate({
      projectId,
      name: "Validator",
      description: "Validates exact task targets",
      systemPrompt: "Report findings, then complete validation.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!coordinator || !validator) throw new Error("Failed to create validation roles");
    coordinatorRoleId = coordinator.id;
    validatorRoleId = validator.id;

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Validation-live",
      coordinatorRoleId,
      roleIds: [validatorRoleId],
    });
    if (!workflow) throw new Error("Failed to create validation workflow");
    workflowId = workflow.id;
    await context.close();
  });

  test("settles a Result validation live in the open drawer while Accept stays enabled", async ({
    page,
  }) => {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `validation-result-${suffix().slice(0, 12)}`,
      title: "Result gate updates live",
      content: "Submit and validate one Result.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const agents = await createAgents(task.id);
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const result = await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: task.id,
      coordinatorAgentId: agents.coordinatorAgentId,
      commandId: `submit-result-${suffix()}`,
      summary: "The answer is ready after one live validation pass.",
    });
    await client.task.requestValidation.mutate({
      projectId,
      taskId: task.id,
      kind: "result",
      request: {
        target: {
          kind: "result_attempt",
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        coordinator: { id: agents.coordinatorAgentId, executionGeneration: 0 },
        validatorRoleId,
      },
      commandId: `request-result-validation-${suffix()}`,
    });

    await openTask(page, task.id);
    await page.getByRole("button", { name: "Open Result review" }).click();
    const accept = page
      .getByTestId("result-panel")
      .getByRole("button", { name: "Accept", exact: true });
    // Validation never gates Accept: accepting cancels the running round. What
    // the round changes live is the drawer's code review section, which reports
    // the pass in progress and then the validator's summary.
    const codeReview = page.getByTestId("result-panel").getByTestId("result-code-review");
    await expect(accept).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(accept).toBeEnabled();
    // `All passes` shows the newest summary only. The pass itself says whether
    // it is still running.
    await codeReview.getByTestId("findings-pass-select").click();
    await page.getByTestId("findings-pass-1").click();
    await expect(codeReview.getByTestId("findings-pass-select")).toHaveText(/Pass 1/);
    await expect(codeReview).toContainText(
      /Validation in progress…|Waiting for a validator to start\./,
      { timeout: UI_TIMEOUT },
    );

    const summary = "No findings. The Result is ready for acceptance.";
    const mcp = await validatorMcp(task.number);
    await mcp.callToolText("complete_validation", { summary });

    await expect(codeReview).toContainText(summary, { timeout: UI_TIMEOUT });
    await expect(codeReview).not.toContainText("Validation in progress…");
    await expect(accept).toBeEnabled();
  });

  test("enables Plan approval when an external decision closes its blocking finding", async ({
    page,
    browser,
  }) => {
    const plan = await createPlanTask("Plan gate updates live");
    const validation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: plan.task.id,
      planId: plan.planId,
      result: "One blocking issue needs an owner decision.",
      findings: [
        {
          severity: "BLOCKER",
          title: "The rollout order is intentionally external",
          detail: "The release procedure already owns this ordering.",
        },
      ],
    });
    const target = await client.task.getValidationTarget.query({
      projectId,
      taskId: plan.task.id,
      selector: { validationId: validation.validationId },
    });
    const findingRef = target?.passes[0]?.findings[0]?.ref;
    if (!findingRef) throw new Error("Blocking Plan finding was not created");

    await openTask(page, plan.task.id);
    const approve = page.getByTestId("plan-approve-full-primary");
    await expect(approve).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(approve).toBeDisabled();
    const tray = page.getByTestId("comment-bar");
    const hint = tray.getByRole("group", { name: "Approve", exact: true });
    const copy = "Resolve the open BLOCKER or MAJOR findings before you can approve this plan.";
    await expect(hint).toHaveAccessibleDescription(copy);
    await expect(tray.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
    const blocked = await approve.boundingBox();
    await hint.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(copy);

    const touch = await browser.newContext({
      baseURL: baseURL(),
      hasTouch: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const touchPage = await touch.newPage();
      await openTask(touchPage, plan.task.id);
      const touchTray = touchPage.getByTestId("comment-bar");
      const touchHint = touchTray.getByRole("group", { name: "Approve", exact: true });
      await expect(touchHint).toHaveAccessibleDescription(copy);
      await touchHint.tap();
      await expect(touchPage.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(copy);
      await expect(touchTray.getByTestId("plan-approve-full-primary")).toBeDisabled();
      await expect(touchTray.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    } finally {
      await touch.close();
    }

    await client.task.actOnValidationFinding.mutate({
      projectId,
      taskId: plan.task.id,
      findingRef,
      action: "reject",
      text: "The existing release procedure is authoritative for rollout ordering.",
      commandId: `reject-plan-finding-${suffix()}`,
    });

    await expect(approve).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(page.getByText(copy, { exact: true })).toHaveCount(0);
    expect(await approve.boundingBox()).toEqual(blocked);
  });

  test("updates an open findings drawer as an external pass reports and completes", async ({
    page,
  }) => {
    const plan = await createPlanTask("Findings drawer updates live");
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: plan.task.id,
      planId: plan.planId,
      result: "The first pass found no issues.",
    });

    await openTask(page, plan.task.id);
    await page.getByRole("button", { name: "Collapse" }).click();
    await page.getByRole("button", { name: "✓ Validated" }).click();
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "Plan validation" });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    // The pass picker lists every pass; its options render in a popup.
    const passSelect = drawer.getByTestId("findings-pass-select");
    await passSelect.click();
    await expect(page.getByTestId("findings-pass-1")).toBeVisible();
    await expect(page.getByTestId("findings-pass-2")).toHaveCount(0);
    // Picking closes the list; Escape would close the drawer with it.
    await page.getByTestId("findings-pass-1").click();
    await expect(passSelect).toHaveText(/Pass 1/);

    await requestPlanValidation({
      taskId: plan.task.id,
      planId: plan.planId,
      coordinatorAgentId: plan.coordinatorAgentId,
      validatorAgentId: plan.validatorAgentId,
    });

    // The open list takes the new pass live, like the drawer under it.
    await passSelect.click();
    await expect(page.getByTestId("findings-pass-2")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.getByTestId("findings-pass-2").click();
    await expect(passSelect).toHaveText(/Pass 2/);
    await expect(drawer.getByText("Validation in progress…")).toBeVisible();

    const findingTitle = "Document the bounded retry delay";
    const mcp = await validatorMcp(plan.task.number);
    await mcp.callToolText("report_finding", {
      severity: "MINOR",
      title: findingTitle,
      detail: "Name the existing retry delay in the plan.",
    });
    await expect(drawer.getByText(findingTitle, { exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    await mcp.callToolText("complete_validation", {
      summary: "The plan is sound with one minor documentation note.",
    });
    // A completed pass has no status line: its summary and findings are the
    // report.
    await expect(
      drawer.getByText("The plan is sound with one minor documentation note."),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByText("Validation in progress…")).toHaveCount(0);
  });
});
