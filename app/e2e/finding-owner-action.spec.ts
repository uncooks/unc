import { expect, test, type Request } from "@playwright/test";

import { loginViaApi } from "./helpers/login";
import { expectCoordinatorFilter, gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";

interface OwnerActionInput {
  projectId?: string;
  taskId?: string;
  findingRef?: string;
  action?: "comment" | "reject";
  text?: string;
  commandId?: string;
}

interface TrpcEnvelope {
  json?: OwnerActionInput;
  "0"?: TrpcEnvelope;
}

function requestInput(request: Request): OwnerActionInput {
  const body = JSON.parse(request.postData() ?? "{}") as TrpcEnvelope;
  const input = (body["0"] ?? body).json;
  if (!input) throw new Error(`Missing tRPC input in ${request.url()}`);
  return input;
}

test.describe("Finding owner action", () => {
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

  /** One plan pass with one open finding; `escalated` adds a coordinator question card. */
  async function seedFinding(title: string, escalated = false) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `fo-${uniqueSuffix()}`,
      title,
      content: "Review the finding.",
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
      content: `# ${title}\n\nReview this plan.`,
    });
    const { validationId } = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: task.id,
      planId,
      result: "The pass found one issue.",
      findings: [
        {
          severity: "MINOR",
          title: "Clarify the retry boundary",
          detail: "The plan should say when retry stops.",
        },
      ],
    });
    const target = await client.task.getValidationTarget.query({
      projectId,
      taskId: task.id,
      selector: { validationId },
    });
    const finding = target?.passes[0]?.findings[0];
    if (!finding) throw new Error("Injected finding was not returned");
    if (escalated) {
      await client.e2e.injectPendingDecisionFinding.mutate({
        projectId,
        taskId: task.id,
        validationId,
        severity: "MINOR",
        title: "Choose the retry scope",
        proposal: "Does retry belong in this plan?",
        options: ["Add retry to the plan.", "Leave retry to the runtime."],
      });
    }
    return { taskId: task.id, planId, findingRef: finding.ref };
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-finding-owner-${unique}@example.com`,
      password: "password12345",
      handle: `pw-finding-owner-${unique}`,
      organizationHandle: `finding-owner-e2e-${unique}`,
    });
  });

  test("setup: project and workflow", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: baseURL() },
    });
    const cookies = await page.context().cookies();
    client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `finding-owner-${uniqueSuffix()}`,
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;
    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates work",
      systemPrompt: "Coordinate the task.",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Finding-review",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;
  });

  test("a comment opens by keyboard, needs text, retries replay-safe and keeps the finding open", async ({
    page,
  }) => {
    const seeded = await seedFinding("Comment on a current finding");
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${seeded.taskId}`);
    await suppressToastPointerEvents(page);

    await page.getByRole("button", { name: "Collapse" }).click();
    // The transcript row is where a finding is first read, and the user can
    // act on it right there.
    const validationRow = page.getByTestId("validation-row");
    await expect(validationRow.getByText("Clarify the retry boundary")).toBeVisible({
      timeout: 20_000,
    });
    await expect(validationRow.getByTestId("finding-owner-action-trigger")).toBeEnabled();
    await page.getByRole("button", { name: "✓ Validated" }).click();
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "Plan validation" });
    await expect(drawer).toBeVisible();
    const trigger = drawer.getByRole("button", {
      name: /Comment on or reject finding .*Clarify the retry boundary/,
    });
    await expect(trigger).toBeEnabled();
    expect(
      await trigger.evaluate((element) => {
        const row = element.parentElement?.parentElement;
        return (
          element.closest("button") === element &&
          row?.querySelector(":scope > button[aria-expanded]") !== null
        );
      }),
    ).toBe(true);
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog", { name: "Comment or reject" });
    await expect(dialog).toBeVisible();
    const text = dialog.getByRole("textbox", { name: /Comment or rejection reason for finding/ });
    const comment = dialog.getByTestId("finding-owner-action-comment");
    const reject = dialog.getByTestId("finding-owner-action-reject");
    await expect
      .poll(async () => dialog.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true);
    await expect(text).toHaveAttribute("aria-required", "true");
    await expect(comment).toBeDisabled();
    await expect(reject).toBeDisabled();
    await text.fill("The runtime policy names the retry boundary; cite it.");

    const failureGate = Promise.withResolvers<undefined>();
    let failedInput: OwnerActionInput | undefined;
    await page.route(
      "**/api/trpc/task.actOnValidationFinding*",
      async (route) => {
        failedInput = requestInput(route.request());
        await failureGate.promise;
        await route.abort("failed");
      },
      { times: 1 },
    );
    await comment.click();
    try {
      await expect(comment).toBeDisabled();
      await expect(reject).toBeDisabled();
    } finally {
      failureGate.resolve(undefined);
    }
    await expect(dialog.getByRole("alert")).toContainText(
      "Couldn't complete the request. Please try again shortly.",
    );
    await expect(comment).toBeEnabled();
    // The refusal keeps the dialog and the text for the retry.
    await expect(dialog).toBeVisible();
    await expect(text).toHaveText("The runtime policy names the retry boundary; cite it.");
    expect(failedInput).toMatchObject({
      projectId,
      taskId: seeded.taskId,
      findingRef: seeded.findingRef,
      action: "comment",
      text: "The runtime policy names the retry boundary; cite it.",
    });
    expect(failedInput?.commandId).toEqual(expect.any(String));

    let retryInput: OwnerActionInput | undefined;
    await page.route(
      "**/api/trpc/task.actOnValidationFinding*",
      async (route) => {
        retryInput = requestInput(route.request());
        await route.continue();
      },
      { times: 1 },
    );
    await comment.click();
    await expect(page.getByText("Comment sent", { exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(retryInput).toMatchObject({
      findingRef: seeded.findingRef,
      action: "comment",
      text: failedInput?.text,
      commandId: failedInput?.commandId,
    });
    // A comment leaves the finding open: the row keeps its action.
    await expect(trigger).toBeEnabled();
  });

  test("a transcript finding moves the row below it in the commit that opens or closes it", async ({
    page,
  }) => {
    const seeded = await seedFinding("Finding disclosure reflows the transcript");
    // A row after the validation, for the finding's disclosure to push and pull.
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: seeded.taskId,
      kind: "assignment",
      text: "Row under the validation.",
      body: "Row under the validation.",
      senderWire: "coordinator",
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${seeded.taskId}`);
    await page.getByRole("button", { name: "Collapse" }).click();
    await expectCoordinatorFilter(page);
    const finding = page
      .getByTestId("validation-row")
      .locator("button[aria-expanded]")
      .filter({ hasText: "Clarify the retry boundary" });
    await expect(finding).toHaveAttribute("aria-expanded", "false", { timeout: 20_000 });

    // Measured from a MutationObserver on the toggle's own attribute: it runs in the
    // microtask after the commit, before any ResizeObserver can report the row's new size,
    // so this is the layout the next frame paints. Returns the next row's top less the
    // finding row's bottom: negative is overlap, positive a gap.
    const gapAtCommit = () =>
      finding.evaluate(
        (button) =>
          new Promise<number>((resolve, reject) => {
            const row = button.closest<HTMLElement>("[data-transcript-index]");
            const next = row
              ? row.parentElement?.querySelector<HTMLElement>(
                  `[data-transcript-index="${String(Number(row.dataset.transcriptIndex) + 1)}"]`,
                )
              : null;
            if (!row || !next) {
              reject(new Error("The validation row has no mounted row after it"));
              return;
            }
            const observer = new MutationObserver(() => {
              observer.disconnect();
              resolve(next.getBoundingClientRect().top - row.getBoundingClientRect().bottom);
            });
            observer.observe(button, { attributes: true, attributeFilter: ["aria-expanded"] });
            (button as HTMLElement).click();
          }),
      );

    expect(Math.abs(await gapAtCommit())).toBeLessThanOrEqual(1);
    await expect(finding).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByTestId("validation-row").getByText("The plan should say when retry stops."),
    ).toBeVisible();
    expect(Math.abs(await gapAtCommit())).toBeLessThanOrEqual(1);
    await expect(finding).toHaveAttribute("aria-expanded", "false");
  });

  test("the pending-decision panel offers reject on a card", async ({ page }) => {
    const seeded = await seedFinding("Pending decision can be rejected", true);
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${seeded.taskId}`);
    await suppressToastPointerEvents(page);
    await page.getByTestId("plan-approve-full-decide").click();
    const panel = page.getByTestId("finding-decision-panel");
    await expect(panel).toBeVisible({ timeout: 20_000 });
    const card = panel
      .getByTestId("finding-decision-pending_decision")
      .filter({ hasText: "Choose the retry scope" });
    await expect(card.getByTestId("finding-decision-option")).toHaveCount(2);
    await card.getByTestId("finding-owner-action-trigger").click();
    const dialog = page.getByRole("dialog", { name: "Comment or reject" });
    await dialog
      .getByRole("textbox", { name: /Comment or rejection reason for finding/ })
      .fill("Retry is out of scope for this plan.");
    await dialog.getByTestId("finding-owner-action-reject").click();
    await expect(page.getByText("Finding rejected", { exact: true })).toBeVisible();
    await expect(panel).toBeHidden({ timeout: 20_000 });
  });

  test("a rejected plan's finding is rejected from the transcript row", async ({ page }) => {
    const seeded = await seedFinding("Reject after the plan is rejected");
    await client.task.rejectPlan.mutate({
      projectId,
      taskId: seeded.taskId,
      feedback: "The plan needs another pass.",
      action: { kind: "reject_plan", ownerKind: "plan", ownerId: seeded.planId },
      commandId: `reject-${uniqueSuffix()}`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${seeded.taskId}`);
    await suppressToastPointerEvents(page);
    await expectCoordinatorFilter(page);

    const validationRow = page.getByTestId("validation-row");
    await expect(validationRow.getByText("Clarify the retry boundary")).toBeVisible({
      timeout: 20_000,
    });
    const trigger = validationRow.getByRole("button", {
      name: /Comment on or reject finding .*Clarify the retry boundary/,
    });
    await expect(trigger).toBeEnabled();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Comment or reject" });
    await expect(dialog).toBeVisible();
    await dialog
      .getByRole("textbox", { name: /Comment or rejection reason for finding/ })
      .fill("The runtime policy owns the retry boundary.");
    await dialog.getByTestId("finding-owner-action-reject").click();
    await expect(page.getByText("Finding rejected", { exact: true })).toBeVisible();
    // Closed now, so the row offers nothing more.
    await expect(validationRow.getByTestId("finding-owner-action-trigger")).toHaveCount(0);
  });
});
