import { rejectPlanWithComment } from "./helpers/plan-region-comment";
import { expect, test, type Page, type Request } from "@playwright/test";
import { gotoResolved } from "./helpers/nav";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";

interface TrpcInput {
  projectId?: string;
  taskId?: string;
  roundId?: string;
  validationRoundId?: string | null;
  commandId?: string;
  feedback?: string;
  target?: { targetKind?: string; planId?: string };
}

interface TrpcEnvelope {
  json?: TrpcInput;
  "0"?: TrpcEnvelope;
}

function requestInput(request: Request): TrpcInput {
  const body = JSON.parse(request.postData() ?? "{}") as TrpcEnvelope;
  const envelope = body["0"] ?? body;
  if (!envelope.json) {
    throw new Error(`Missing tRPC input in ${request.url()}`);
  }
  return envelope.json;
}

test.describe("Plan validation cancellation", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";

  function baseURL(): string {
    const value = test.info().project.use.baseURL;
    if (!value) throw new Error("Playwright baseURL is not set");
    return value;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  async function seedRunningPlan(title: string, withOutsideBlocker = false) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `vc-${uniqueSuffix()}`,
      title,
      content: "Review this plan before execution.",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    const { planId } = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: task.id,
      content: `# ${title}\n\nRun the planned work.`,
    });
    if (withOutsideBlocker) {
      const { validationId } = await client.e2e.injectCompletedValidation.mutate({
        projectId,
        taskId: task.id,
        planId,
        kind: "plan",
        status: "completed",
        attempt: 1,
        result: "A prior pass found an unresolved blocker.",
        findings: [
          {
            severity: "BLOCKER",
            title: "Resolve the prior blocker",
            decisionNote: "Choose how this blocker should be handled.",
          },
        ],
      });
      await client.e2e.injectPendingDecisionFinding.mutate({
        projectId,
        taskId: task.id,
        validationId,
        severity: "MAJOR",
        title: "Choose the prior blocker's scope",
        proposal: "Which scope should the revised plan cover?",
        options: ["Expand the plan scope.", "Keep the current scope."],
      });
    }
    await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: task.id,
      planId,
      kind: "plan",
      status: "running",
      attempt: withOutsideBlocker ? 2 : 1,
      result: "Validation is still running.",
    });
    const validation = await client.task.validationSlice.query({
      projectId,
      taskId: task.id,
    });
    const gate = validation.browserValidationGates.plan?.gate;
    if (!gate) throw new Error("Expected the current Plan gate");
    expect(gate.postCancellation).toMatchObject({ open: !withOutsideBlocker });
    if (!gate.postCancellation) throw new Error("Expected an active validation round");
    return { taskId: task.id, planId, roundId: gate.postCancellation.roundId };
  }

  async function openPlan(page: Page, taskId: string) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByText(/Validating… \(pass [12]\)/)).toBeVisible({ timeout: 20_000 });
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-plan-cancel-${unique}@example.com`,
      password: "password12345",
      handle: `pw-plan-cancel-${unique}`,
      organizationHandle: `plan-cancel-e2e-${unique}`,
    });
  });

  test("setup: project and validation workflow", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: baseURL() },
    });
    const cookies = await page.context().cookies();
    client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    // `task.create` copies the preferred effort onto validatable tasks; pin it
    // off so each seeded plan starts with a zero budget.
    await client.user.updateUiPrefs.mutate({ validationEffort: "off" });

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `plan-cancel-${uniqueSuffix()}`,
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates task work",
      systemPrompt: "Coordinate task work.",
      agent: { type: "claude", model: "claude" },
    });
    const validator = await client.role.create.mutate({
      projectId,
      name: "Validator",
      description: "Validates plans",
      systemPrompt: "Validate plans.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!coordinator || !validator) throw new Error("Failed to create workflow roles");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Plan-review",
      coordinatorRoleId: coordinator.id,
      roleIds: [validator.id],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;
  });

  test("Cancel is keyboard reachable, sends exact witnesses, and keeps its command on retry", async ({
    page,
  }) => {
    const plan = await seedRunningPlan("Cancel from the plan footer");
    await openPlan(page, plan.taskId);

    const approve = page.getByTestId("plan-approve-full-primary");
    const reject = page.getByRole("button", { name: "Reject", exact: true });
    await expect(approve).toBeEnabled();
    await expect(reject).toBeEnabled();

    const failureGate = Promise.withResolvers<undefined>();
    let failedInput: TrpcInput | undefined;
    await page.route(
      "**/api/trpc/task.cancelValidation*",
      async (route) => {
        failedInput = requestInput(route.request());
        await failureGate.promise;
        await route.abort("failed");
      },
      { times: 1 },
    );

    const cancel = page.getByRole("button", { name: "Cancel validation" });
    await expect(cancel).toBeEnabled();
    await cancel.focus();
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Enter");
    try {
      await expect(cancel).toBeDisabled();
      await expect(cancel).toHaveText("Cancel");
    } finally {
      failureGate.resolve(undefined);
    }

    await expect(page.getByText(/^Cancellation failed:/)).toBeVisible();
    await expect(cancel).toBeEnabled();
    expect(failedInput).toMatchObject({
      projectId,
      taskId: plan.taskId,
      roundId: plan.roundId,
      target: { targetKind: "plan", planId: plan.planId },
    });
    expect(failedInput?.commandId).toEqual(expect.any(String));

    let retryInput: TrpcInput | undefined;
    await page.route(
      "**/api/trpc/task.cancelValidation*",
      async (route) => {
        retryInput = requestInput(route.request());
        await route.continue();
      },
      { times: 1 },
    );
    await cancel.click();
    await expect(page.getByText("Validation cancelled", { exact: true })).toBeVisible();
    expect(retryInput).toMatchObject({
      projectId,
      taskId: plan.taskId,
      roundId: plan.roundId,
      target: { targetKind: "plan", planId: plan.planId },
      commandId: failedInput?.commandId,
    });
  });

  test("Approve atomically carries the active validation round", async ({ page }) => {
    const plan = await seedRunningPlan("Approve during validation");
    await openPlan(page, plan.taskId);

    let cancelRequests = 0;
    let approvalInput: TrpcInput | undefined;
    page.on("request", (request) => {
      if (request.url().includes("task.cancelValidation")) cancelRequests += 1;
    });
    await page.route(
      "**/api/trpc/task.approvePlan*",
      async (route) => {
        approvalInput = requestInput(route.request());
        await route.continue();
      },
      { times: 1 },
    );

    await page.getByTestId("plan-approve-full-primary").click();
    await expect(page.getByTestId("transcript-user-act-plan-approved")).toBeVisible();
    expect(approvalInput).toMatchObject({
      projectId,
      taskId: plan.taskId,
      validationRoundId: plan.roundId,
    });
    expect(cancelRequests).toBe(0);
  });

  test("outside findings and decisions keep Approve blocked after the live round is excluded", async ({
    page,
  }) => {
    const plan = await seedRunningPlan("Outside findings remain gated", true);
    await openPlan(page, plan.taskId);

    await expect(page.getByTestId("plan-approve-full-primary")).toBeDisabled();
    // A rejection has no findings gate, so Reject stays available.
    await expect(page.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    await expect(page.getByTestId("plan-approve-full-chevron")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel validation" })).toBeEnabled();
    await expect(page.getByTestId("plan-approve-full-decide")).toBeVisible();
  });

  test("Reject atomically carries the active validation round", async ({ page }) => {
    const plan = await seedRunningPlan("Reject during validation");
    await openPlan(page, plan.taskId);

    let rejectionInput: TrpcInput | undefined;
    await page.route(
      "**/api/trpc/task.rejectPlan*",
      async (route) => {
        rejectionInput = requestInput(route.request());
        await route.continue();
      },
      { times: 1 },
    );
    await rejectPlanWithComment(page, "Revise the order of the steps.", "Run the planned work.");
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible();
    expect(rejectionInput).toMatchObject({
      projectId,
      taskId: plan.taskId,
      comments: [
        expect.objectContaining({
          quote: expect.stringMatching(/\S/),
          body: "Revise the order of the steps.",
        }),
      ],
      validationRoundId: plan.roundId,
    });
  });
});
