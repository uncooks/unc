import { expect, test, type Page } from "@playwright/test";

import { createTrpcClient } from "./helpers/trpc-client";
import { gotoResolved } from "./helpers/nav";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { unroute } from "./helpers/routes";

const UI_TIMEOUT = 20_000;

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

test.describe("Finding decision panel", () => {
  test.describe.configure({ mode: "serial" });

  let client: ReturnType<typeof createTrpcClient>;
  let credentials: { email: string; password: string };
  let projectId = "";
  let workflowId = "";
  let coordinatorRoleId = "";
  let planTaskId = "";
  let resultTaskId = "";
  let chatTaskId = "";
  let chatValidationId = "";

  async function openTask(page: Page, taskId: string) {
    await loginViaApi(page, credentials);
    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");
  }

  async function createTask(slug: string, title: string, requirePlanApproval = false) {
    return client.task.create.mutate({
      projectId,
      workflowId,
      slug,
      title,
      content: "Exercise a finding decision without agent authority.",
      deliverable: "answer",
      requirePlanApproval,
    });
  }

  test.beforeAll(async ({ browser, request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-decisions-${unique}@example.com`,
      password: "password12345",
      handle: `pwdecisions${unique.slice(0, 6)}`,
      organizationHandle: `decisions-org-${unique}`,
    });
    credentials = { email: seed.email, password: seed.password };
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginViaApi(page, credentials);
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
      slug: `decisions-${unique}`,
    });
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Decision coordinator",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Coordinator role creation failed");
    coordinatorRoleId = role.id;
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId,
      roleIds: [],
    });
    if (!workflow) throw new Error("Workflow creation failed");
    workflowId = workflow.id;

    const planTask = await createTask(
      `decision-plan-${unique.slice(0, 10)}`,
      "Decide plan findings",
      true,
    );
    planTaskId = planTask.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: planTaskId,
      preset: "plan_authoring",
    });
    const plan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: planTaskId,
      content: "# Plan\n\nUse the selected storage contract.",
    });
    // The validator suggested two owner questions as it reported them, so the
    // pass's report (the chat row) carries them. A suggestion is the
    // coordinator's to triage and raises no card; the coordinator escalated
    // two other findings, and those are the cards.
    const planValidation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: planTaskId,
      planId: plan.planId,
      result: "Two scope questions for the coordinator.",
      findings: [
        {
          severity: "MAJOR",
          title: "Paginate the listing",
          detail: "The listing grows without bound.",
          decisionNote: "Ask whether pagination is in scope.",
        },
        {
          severity: "MAJOR",
          title: "Name the retry limit",
          decisionNote: "Ask which limit the runtime enforces.",
        },
      ],
    });
    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: planTaskId,
      validationId: planValidation.validationId,
      title: "Choose the storage contract",
      detail: "The public format changes either way.",
      proposal: "Which storage contract should the plan use?",
      options: ["Use contract A.", "Use contract B."],
    });
    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: planTaskId,
      validationId: planValidation.validationId,
      title: "Choose the compatibility window",
      proposal: "How long should the old format stay readable?",
      options: ["Keep compatibility for 30 days.", "Drop compatibility now."],
    });

    const resultTask = await createTask(
      `decision-result-${unique.slice(0, 10)}`,
      "Decide Result disputes",
    );
    resultTaskId = resultTask.id;
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: resultTaskId,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
      state: "idle",
      seedLifecycle: true,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: resultTaskId,
      preset: "executing",
    });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: resultTaskId,
      coordinatorAgentId: coordinator.agentId,
      commandId: `submit-${unique}`,
      summary: "The Result is ready, but the coordinator disputes two findings.",
    });
    const resultValidation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: resultTaskId,
      kind: "result",
      result: "The coordinator declined both requested fixes.",
    });
    for (const [title, proposal] of [
      ["The response omits the migration note", "Add the migration note."],
      ["The response keeps a deprecated field", "Remove the deprecated field."],
      ["The response skips the changelog", "Add a changelog entry."],
    ] as const) {
      // Escalated to the person, which is the only kind of finding that
      // reaches one: `findingDecisionCards` is `pendingDecisionsForTask` and
      // nothing else. A `wont_fix` the coordinator already settled is not a
      // decision anyone is waiting on, and it never reaches this panel.
      await client.e2e.injectPendingDecisionFinding.mutate({
        projectId,
        taskId: resultTaskId,
        validationId: resultValidation.validationId,
        title,
        proposal,
      });
    }

    const chatTask = await createTask(
      `decision-chat-${unique.slice(0, 10)}`,
      "Push a chat finding decision",
      true,
    );
    chatTaskId = chatTask.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: chatTaskId,
      preset: "plan_authoring",
    });
    const rejectedPlan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: chatTaskId,
      approvalStatus: "rejected",
      content: "# Rejected plan\n\nThe coordinator is revising this plan.",
    });
    const chatValidation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: chatTaskId,
      planId: rejectedPlan.planId,
      result: "No finding yet.",
    });
    chatValidationId = chatValidation.validationId;
    await context.close();
  });

  test("resolves pending decisions from plan approval, in the composer slot", async ({ page }) => {
    await openTask(page, planTaskId);
    // The plan view states the gate and offers the way to the decision; the
    // decision itself is made beside the composer, where ask_user lives.
    const tray = page.getByTestId("comment-bar");
    const hint = tray.getByRole("group", { name: "Approve", exact: true });
    const copy = "Resolve the pending finding decisions before you can approve this plan.";
    await expect(hint).toHaveAccessibleDescription(copy, { timeout: UI_TIMEOUT });
    await expect(hint.getByTestId("plan-approve-full-blocked")).toHaveText(copy);
    await tray.getByRole("button", { name: "Reject", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(hint).toBeFocused();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(copy);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("finding-decision-panel")).toBeHidden();
    await tray.getByTestId("plan-approve-full-decide").click();
    const panel = page.getByTestId("finding-decision-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(panel.getByText("2 findings need your decision")).toBeVisible();

    // The concise transcript carries the pass's report first-class: the
    // summary and one line per finding, with the live state beside each. The
    // validator's suggestions wait on the coordinator, not on the owner.
    const validationRow = page.getByTestId("validation-row");
    await expect(validationRow).toBeVisible();
    await expect(validationRow.getByText("Two scope questions for the coordinator.")).toBeVisible();
    await expect(validationRow.getByText("Paginate the listing")).toBeVisible();
    await expect(validationRow.getByText("TRIAGE", { exact: true })).toHaveCount(2);
    await expect(panel.getByText("Paginate the listing")).toHaveCount(0);

    // Each card states the coordinator's question and its options. Picking an
    // option opens an optional note, and Send records the option's text.
    const storage = page
      .getByTestId("finding-decision-pending_decision")
      .filter({ hasText: "Choose the storage contract" });
    await expect(storage.getByTestId("finding-question")).toHaveText(
      "Which storage contract should the plan use?",
    );
    await expect(storage.getByTestId("finding-decision-option")).toHaveCount(2);
    await storage
      .getByTestId("finding-decision-option")
      .filter({ hasText: "Use contract B." })
      .click();
    await expect(storage.getByTestId("finding-decision-chosen")).toHaveText(
      "Option 2: Use contract B.",
    );
    await expect(storage.getByRole("textbox", { name: /^Note for / })).toBeVisible();
    await storage.getByTestId("finding-decision-send").click();
    await expect(storage).toBeHidden({ timeout: UI_TIMEOUT });

    // An own answer is the owner's words; Send waits for them.
    const compatibility = page
      .getByTestId("finding-decision-pending_decision")
      .filter({ hasText: "Choose the compatibility window" });
    await expect(compatibility.getByTestId("finding-decision-own")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await compatibility.getByTestId("finding-decision-own").click();
    await expect(compatibility.getByTestId("finding-decision-send")).toBeDisabled();
    await compatibility
      .getByRole("textbox", { name: /^Your answer for / })
      .fill("Keep compatibility for 60 days.");
    await compatibility.getByTestId("finding-decision-send").click();
    await expect(panel).toBeHidden({ timeout: UI_TIMEOUT });
  });

  test("resolves pending findings in the Result drawer's code review", async ({ page }) => {
    const decisions: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.answerValidationFinding")) {
        decisions.push(request.postData() ?? "");
      }
    });
    await openTask(page, resultTaskId);
    const drawer = page.getByRole("dialog", { name: "Result" });
    const panel = drawer.getByTestId("result-code-review");
    const row = (title: string) =>
      panel.getByTestId("finding-decision-pending_decision").filter({ hasText: title });
    const option = (card: ReturnType<typeof row>, text: string) =>
      card.getByTestId("finding-decision-option").filter({ hasText: text });
    // The submission card opens the review; its code review carries the same
    // controls as the composer's panel, and a decision that lands closes it.
    const openReview = async () => {
      await page.getByRole("button", { name: "Open Result review" }).click();
      await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    };

    await openReview();
    await expect(panel.getByTestId("finding-decision-pending_decision")).toHaveCount(3, {
      timeout: UI_TIMEOUT,
    });
    // Accept is not gated by the waiting decisions: it overrides them.
    await expect(drawer.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();

    // An option by the button, with a note.
    const migration = row("The response omits the migration note");
    await option(migration, "Keep the current scope.").click();
    const migrationNote = migration.getByRole("textbox", { name: /^Note for / });
    await expect(migrationNote).toBeFocused();
    await expect(migrationNote).not.toHaveAttribute("aria-required", "true");
    await migrationNote.fill("The note belongs in a separate document.");
    await migration.getByTestId("finding-decision-send").click();
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toContain('"option":2');
    expect(decisions[0]).toContain("The note belongs in a separate document.");

    // An option by Mod-Enter with the note left empty: no note is sent.
    await openReview();
    await expect(row("The response omits the migration note")).toHaveCount(0);
    const deprecated = row("The response keeps a deprecated field");
    await option(deprecated, "Make the proposed change.").click();
    const deprecatedNote = deprecated.getByRole("textbox", { name: /^Note for / });
    await expect(deprecatedNote).toBeFocused();
    await deprecatedNote.press("ControlOrMeta+Enter");
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(decisions).toHaveLength(2);
    expect(decisions[1]).toContain('"option":1');
    expect(decisions[1]).not.toContain('"note"');

    // A failed answer keeps the drawer, the open input and its text.
    await openReview();
    const changelog = row("The response skips the changelog");
    await changelog.getByTestId("finding-decision-own").click();
    const changelogAnswer = changelog.getByRole("textbox", { name: /^Your answer for / });
    await expect(changelogAnswer).toHaveAttribute("aria-required", "true");
    await changelogAnswer.pressSequentially("Changelogs are generated at release.", { delay: 5 });
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("task.answerValidationFinding")) {
        await route.abort("connectionfailed");
        return;
      }
      await route.fallback();
    });
    await changelogAnswer.press("ControlOrMeta+Enter");
    await expect(page.locator('[data-sonner-toast][data-type="error"]')).toContainText(
      "Couldn't complete the request. Please try again shortly.",
      { timeout: UI_TIMEOUT },
    );
    await expect(drawer).toBeVisible();
    await expect(changelogAnswer).toHaveText("Changelogs are generated at release.");
    expect(decisions).toHaveLength(3);
    expect(decisions[2]).toContain("Changelogs are generated at release.");

    await unroute(page, "**/api/trpc/**");
    await changelog.getByTestId("finding-decision-send").click();
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(decisions).toHaveLength(4);
    expect(decisions[3]).toContain('"answer":"Changelogs are generated at release."');

    await openReview();
    await expect(panel.getByTestId("finding-decision-pending_decision")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
  });

  test("pushes a new pending decision into chat and raises finding attention", async ({ page }) => {
    await openTask(page, chatTaskId);
    await expect(page.getByTestId("finding-decision-panel")).toBeHidden();

    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: chatTaskId,
      validationId: chatValidationId,
      title: "Choose the retry boundary",
      detail: "The rejected plan left this scope question open.",
      proposal: "Retry only idempotent writes.",
    });

    await expect(page.getByTestId("finding-decision-panel")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      page.getByTestId("finding-decision-panel").getByText("Choose the retry boundary"),
    ).toBeVisible();
    // The pass's chat row does NOT gain a line for it: the row is the report
    // the validator returned at completion, and this finding came after.
    await expect(
      page.getByTestId("validation-row").getByText("DECISION", { exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(async () => {
        const snapshot = await client.task.snapshot.query({ projectId, taskId: chatTaskId });
        return snapshot?.taskState.attention ?? [];
      })
      .toContain("finding_decision");
  });
});
