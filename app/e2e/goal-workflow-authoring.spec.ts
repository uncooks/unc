import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { fillMilkdown } from "./helpers/editor";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { openProjectSettings } from "./helpers/sidebar";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";

/**
 * Goal-workflow authoring (unc/goal-workflow-authoring-504): the product
 * write path for creating a goal workflow through the settings dialog in a
 * fresh (non-dev-seeded) project — NOT via the `e2e.injectGoalWorkflow` test
 * helper, which is reserved for staging state that has no runtime-free public
 * path. Covers: the Description textarea + Goal switch persisting, the
 * neutral `Target` marker rendering on the workflow's matrix group, and the
 * task-setup Task/Goal kind toggle appearing once a goal workflow exists.
 */
function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

test.describe("Goal workflow authoring — settings UI", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  const UI_TIMEOUT = 20_000;

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-goalauth-${unique}@example.com`,
      password: "password12345",
      handle: `pwgoalauth-${unique}`,
      organizationHandle: `goalauth-e2e-org-${unique}`,
    });
  });

  test("author a goal workflow via the settings dialog; Target marker renders; the setup picker withholds it without a repository", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    // Authenticate via the API (no visit to `/`) rather than the login form.
    // The project is created below through the tRPC back-channel — which does
    // NOT push a `project.list` WS invalidation — so if we loaded `/` first,
    // the sidebar would persist an (empty) `project.list` to IndexedDB as
    // *fresh* (`staleTime: 10_000`, `providers.tsx`) and the later project-page
    // load would restore that empty list instead of the just-created project.
    // Same pattern the sibling api-tasks / queue-settings specs use.
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = uniqueSuffix();
    // Freshly created project — not the dev-seeded one — so the goal workflow
    // + toggle only exist because this test authored them.
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `goalauth-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
    const projectId = project.id;

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectId, "workflows");

    // Coordinator role, through the settings UI.
    await page.getByTestId("settings-add-role").click();
    const coordDialog = page.getByTestId("settings-role-dialog");
    await coordDialog.getByTestId("settings-role-name").fill("Coordinator-GoalAuth");
    await coordDialog.getByTestId("settings-role-description").fill("Coordinates goal work");
    await fillMilkdown(
      coordDialog.getByTestId("settings-role-system-prompt"),
      "You coordinate goal work.",
    );
    await coordDialog.getByTestId("settings-role-submit").click();
    await expect(page.getByText("Role created")).toBeVisible({ timeout: UI_TIMEOUT });

    // Validator worker role, through the settings UI.
    await page.getByTestId("settings-add-role").click();
    const validatorDialog = page.getByTestId("settings-role-dialog");
    await validatorDialog.getByTestId("settings-role-name").fill("Validator-GoalAuth");
    await validatorDialog.getByTestId("settings-role-description").fill("Validates goal work");
    await fillMilkdown(
      validatorDialog.getByTestId("settings-role-system-prompt"),
      "You validate goal work.",
    );
    await validatorDialog.getByTestId("settings-role-is-validator").click();
    await validatorDialog.getByTestId("settings-role-submit").click();
    await expect(page.getByText("Role created")).toBeVisible({ timeout: UI_TIMEOUT });

    // Author the goal workflow: name, coordinator, description, goal toggle.
    await page.getByTestId("settings-add-workflow").click();
    const wfDialog = page.getByTestId("settings-workflow-dialog");
    await wfDialog.getByTestId("settings-workflow-name").fill("Goalflow-Authored");
    const coordTrigger = wfDialog.getByTestId("settings-workflow-coordinator-trigger");
    await coordTrigger.click();
    await page
      .getByTestId("settings-workflow-coordinator-option")
      .filter({ hasText: "Coordinator-GoalAuth" })
      .click();
    await expect(coordTrigger).toContainText("Coordinator-GoalAuth", { timeout: UI_TIMEOUT });
    await wfDialog
      .getByTestId("settings-workflow-description")
      .fill("Ships the whole feature end to end.");
    // Workflow kind is one segmented choice (Standard / Goal / Collab), not a
    // boolean "Goal workflow" switch — `settings-workflow-goal-toggle` no longer
    // exists. Selecting Goal here sends isGoalWorkflow=true AND
    // isCollabWorkflow=false.
    await wfDialog.getByTestId("settings-workflow-kind-goal").click();
    await wfDialog.getByTestId("settings-workflow-submit").click();
    await expect(page.getByText("Workflow created")).toBeVisible({ timeout: UI_TIMEOUT });

    const wfGroup = page
      .getByTestId("settings-workflow-group")
      .filter({ hasText: "Goalflow-Authored" });
    await expect(wfGroup).toBeVisible({ timeout: UI_TIMEOUT });

    // Add the validator role as a participant. Membership lives in an expanded
    // detail row — a SIBLING of the workflow row, not a child — so the picker
    // and member rows are located on the page rather than inside `wfGroup`.
    // Only one workflow exists here.
    await wfGroup.click();
    await page.getByTestId("settings-workflow-add-role").click();
    await page
      .getByTestId("settings-workflow-add-role-option")
      .filter({ hasText: "Validator-GoalAuth" })
      .click();
    await expect(
      page.getByTestId("settings-workflow-role-row").filter({ hasText: "Validator-GoalAuth" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    // A goal workflow is marked by a `Target` glyph beside its name.
    await expect(wfGroup.getByTestId("settings-workflow-goal-chip")).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // Field round-trip confirmed server-side too.
    const rolesList = await client.role.list.query({ projectId });
    const coordRole = rolesList.find((r) => r.name === "Coordinator-GoalAuth");
    const validatorRole = rolesList.find((r) => r.name === "Validator-GoalAuth");
    if (!coordRole || !validatorRole) throw new Error("Expected roles not found");
    expect(validatorRole.isValidator).toBe(true);

    // The membership row renders optimistically, before its write commits.
    const readGoalWorkflow = async () =>
      (await client.workflow.list.query({ projectId })).find((w) => w.name === "Goalflow-Authored");
    await expect
      .poll(async () => (await readGoalWorkflow())?.defaultValidatorRoleId, {
        timeout: UI_TIMEOUT,
      })
      .toBe(validatorRole.id);
    const goalWf = await readGoalWorkflow();
    if (!goalWf) throw new Error("Goal workflow not found");
    expect(goalWf.isGoalWorkflow).toBe(true);
    // The form sends BOTH kind flags, so picking Goal must also clear collab.
    expect(goalWf.isCollabWorkflow).toBe(false);
    expect(goalWf.description).toBe("Ships the whole feature end to end.");
    expect(goalWf.defaultValidatorRoleId).toBe(validatorRole.id);

    // A plain regular workflow + task, purely so a task-setup view can be
    // opened to check the workflow picker. Not part of the authoring assertion.
    const regularWf = await client.workflow.create.mutate({
      projectId,
      name: "Regular-GoalAuth",
      coordinatorRoleId: coordRole.id,
      roleIds: [],
    });
    if (!regularWf) throw new Error("Failed to create regular workflow");
    const task = await client.task.create.mutate({
      projectId,
      workflowId: regularWf.id,
      slug: `task-${unique}`,
      title: "Task for setup view",
      content: "content",
      requirePlanApproval: false,
      deliverable: "answer",
    });

    await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByTestId("task-setup-content")).toBeVisible({ timeout: UI_TIMEOUT });
    // A goal needs a repository and this project has none, so the setup
    // picker omits the goal workflow and lists only the regular one. Goal
    // options with a repository are covered in `goal-ui.spec.ts`.
    await page.getByTestId("task-setup-workflow-trigger").click();
    await expect(page.getByTestId(`task-setup-workflow-option-${regularWf.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId(`task-setup-workflow-option-${goalWf.id}`)).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect((await client.task.entity.query({ projectId, id: task.id }))?.kind).toBe("regular");
  });
});
