import { sealForAccount } from "./helpers/sealed-secrets";
import { expect, test, type Page } from "@playwright/test";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { revealRowControl } from "./helpers/sidebar";

const UI_TIMEOUT = 20_000;
const MOBILE = { width: 390, height: 844 };

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

async function loginAndOpen(
  page: Page,
  credentials: { email: string; password: string },
  taskId: string,
) {
  await loginViaApi(page, credentials);
  await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
}

test.describe("composite task state in product UI", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  const taskIds = new Map<string, string>();

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-task-state-${unique}@example.com`,
      password: "password12345",
      handle: `pwtaskstate${unique.slice(0, 7)}`,
      organizationHandle: `task-state-org-${unique}`,
    });
  });

  test("setup representative task states", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: baseURL() },
    });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `task-state-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Project creation failed");
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Role creation failed");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Workflow creation failed");

    const cases = [
      ["Setup state", null],
      ["Execution state", "executing"],
      ["Assessment state", "assessing"],
      ["Blocked attention state", "plan_authoring"],
      ["Terminal error state", "closed_error"],
      ["Terminal success state", "closed_success"],
    ] as const;
    for (const [index, [title, preset]] of cases.entries()) {
      const task = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `state-${String(index)}-${unique.slice(0, 12)}`,
        title,
        content: `${title} fixture`,
        requirePlanApproval: title === "Blocked attention state",
      });
      taskIds.set(title, task.id);
      if (preset) {
        await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: task.id, preset });
      }
      if (title === "Blocked attention state") {
        await client.e2e.injectPendingPlan.mutate({
          projectId,
          taskId: task.id,
          content: "# Plan\n\nWait for the rendered user decision.",
          approvalStatus: "pending",
        });
      }
    }
  });

  test("desktop rows stay compact while detail surfaces show full state", async ({
    page,
  }, testInfo) => {
    const attentionId = taskIds.get("Blocked attention state");
    if (!attentionId) throw new Error("Attention task missing");
    await loginAndOpen(page, seed, attentionId);

    // A `setup` task is a backlog draft row: no status dot, just its `#N` and
    // title.
    const setupId = taskIds.get("Setup state");
    if (!setupId) throw new Error("Setup state missing");
    const setupRow = page.getByTestId(`sidebar-task-link-${setupId}`).first();
    await expect(setupRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(setupRow).toHaveAccessibleName(/^#\d+\s*Setup state/);
    await expect(setupRow.getByRole("img")).toHaveCount(0);
    expect((await setupRow.boundingBox())?.height).toBeLessThanOrEqual(38);

    const expected = [
      ["Execution state", "execute"],
      ["Assessment state", "assess"],
      ["Blocked attention state", "plan"],
      ["Terminal error state", "closed"],
    ] as const;
    for (const [title, phase] of expected) {
      const taskId = taskIds.get(title);
      if (!taskId) throw new Error(`${title} missing`);
      const row = page.getByTestId(`sidebar-task-link-${taskId}`).first();
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(row).toHaveAccessibleName(new RegExp(`^${phase}`));
      const box = await row.boundingBox();
      expect(box?.height).toBeLessThanOrEqual(38);
    }

    await expect(
      page.locator("main").getByRole("heading", { name: "Plan pending approval", exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      page.getByTestId(`sidebar-task-link-${attentionId}`).first().getByRole("img"),
    ).toHaveAttribute("aria-label", /Awaiting approval/);
    const doneToggle = page.getByTestId(`sidebar-done-toggle-${projectId}`);
    await revealRowControl(page.getByTestId(`sidebar-project-link-${projectId}`), doneToggle);
    await doneToggle.click();
    for (const [title, label] of [["Terminal success state", "closed · success"]] as const) {
      const taskId = taskIds.get(title);
      if (!taskId) throw new Error(`${title} missing`);
      await expect(
        page
          .getByTestId(`sidebar-done-list-${projectId}`)
          .getByTestId(`sidebar-task-link-${taskId}`),
      ).toBeVisible();
      await expect(
        page
          .getByTestId(`sidebar-done-list-${projectId}`)
          .getByTestId(`sidebar-task-link-${taskId}`)
          .getByRole("img"),
      ).toHaveAttribute("aria-label", new RegExp(`^${label.replace("·", "\\·")}`));
    }

    await page.screenshot({
      path: testInfo.outputPath("task-state-product-desktop.png"),
      fullPage: true,
    });
  });

  test.describe("mobile", () => {
    test.use({ viewport: MOBILE });

    test("terminal detail wraps without horizontal overflow", async ({ page }, testInfo) => {
      const errorId = taskIds.get("Terminal error state");
      if (!errorId) throw new Error("Terminal error task missing");
      await loginAndOpen(page, seed, errorId);
      await expect(page.locator("main").getByText("Error", { exact: false }).first()).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath("task-state-product-mobile.png"),
        fullPage: true,
      });
    });
  });
});
