import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { expect, test, type Page } from "@playwright/test";
import { gateCommandProcedure } from "./helpers/command-outbox";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { hoverProjectRow, hoverTaskRow } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { stableCentre } from "./helpers/touch";
import { createTrpcClient } from "./helpers/trpc-client";

/**
 * Archiving the open task from the Tasks pane, by its × or by a drop on the
 * project header's archive button, or by the task setup view's Archive, opens the closest task left
 * (`pickArchiveNeighbor`). Archiving any other row keeps the open task. Each test gets its own project, so its rows
 * are the only ones in the pane.
 */

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

/** Load-tolerant window: one pglite worker shares the box with a prod build. */
const UI_TIMEOUT = 20_000;

let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
let client: ReturnType<typeof createTrpcClient>;

interface Draft {
  id: string;
  number: number;
}

/** A project with one workflow and `count` drafts, oldest first. Its
 *  onboarding Manager tasks are archived unless `keepOnboarding`, which leaves
 *  the project with nothing archived. */
async function projectWithDrafts(count: number, { keepOnboarding = false } = {}) {
  const slug = `qarch-${uniqueSuffix()}`;
  const project = await client.e2e.seedRepositoryProject.mutate({
    accountId: seed.organizationId,
    slug,
    repo: {
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      forgeRepoId: "1",
      gitToken: "test-placeholder-token",
    },
  });
  // Archive the project's onboarding Manager tasks so its rows are the drafts alone.
  for (const onboarding of keepOnboarding
    ? []
    : await client.task.list.query({ projectId: project.id, kinds: ["manager"] }))
    await client.task.updateStatus.mutate({
      projectId: project.id,
      id: onboarding.id,
      ...(await renderedAbandonActionCredentials(client, project.id, onboarding.id)),
    });
  const coordinator = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator-E2E",
    description: "Task coordinator",
    systemPrompt: "You coordinate tasks",
    agent: { type: "claude", model: "claude" },
  });
  if (!coordinator) throw new Error("Failed to create coordinator role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Default-E2E",
    coordinatorRoleId: coordinator.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("Failed to create workflow");
  const create = async (title: string, relatedTaskId?: string): Promise<Draft> => {
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      relatedTaskId,
      slug: `qarch-${uniqueSuffix()}`,
      title,
      content: title,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    return { id: task.id, number: task.number };
  };
  const drafts: Draft[] = [];
  for (let index = 0; index < count; index++) {
    drafts.push(await create(`Quick archive draft ${String(index)} ${uniqueSuffix()}`));
  }
  return { projectId: project.id, slug, coordinatorRoleId: coordinator.id, create, drafts };
}

async function openTask(page: Page, task: Draft): Promise<void> {
  await gotoResolved(page, `${projectBaseURL()}/api/go/task/${task.id}`);
  await suppressToastPointerEvents(page);
  await expect(page.getByTestId(`sidebar-task-link-${task.id}`)).toBeVisible({
    timeout: UI_TIMEOUT,
  });
}

async function pressArchive(page: Page, task: Draft): Promise<void> {
  await hoverTaskRow(page, task.id);
  await page.getByTestId(`sidebar-task-archive-${task.id}`).click();
}

/** Lifts `task`'s row and carries it onto the project's archive button,
 *  which shows for the length of the drag. */
async function dropOnArchive(page: Page, projectId: string, task: Draft): Promise<void> {
  const from = await stableCentre(page.getByTestId(`sidebar-task-link-${task.id}`), "row");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y - 12, { steps: 4 });
  await expect(page.getByTestId(`sidebar-task-link-${task.id}`)).toHaveAttribute(
    "data-dragging",
    /.*/,
  );
  const archive = page.getByTestId(`sidebar-done-toggle-${projectId}`);
  await expect(archive).toBeVisible();
  const to = await stableCentre(archive, "archive button");
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

async function pressSetupArchive(page: Page): Promise<void> {
  const button = page.getByTestId("task-setup-archive");
  await expect(button).toBeEnabled({ timeout: UI_TIMEOUT });
  await button.click();
}

const taskUrl = (slug: string, task: Draft) => new RegExp(`/${slug}/${String(task.number)}$`);
const managerUrl = (slug: string) => new RegExp(`/${slug}$`);

test.describe("Tasks pane: quick archive navigation", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-qarch-${unique}@example.com`,
      password: "password12345",
      handle: `pwqarch-${unique}`,
      organizationHandle: `qarch-e2e-org-${unique}`,
    });
  });

  test.beforeEach(async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/home`);
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  });

  test("× on the open draft opens the row below it", async ({ page }) => {
    // Rows run newest first: [2, 1, 0].
    const { slug, drafts } = await projectWithDrafts(3);
    const [oldest, middle] = drafts as [Draft, Draft, Draft];
    await openTask(page, middle);
    // `.task-sel` bleeds into the content surface and leaves the row's content
    // box as it is: the open draft's title right edge equals an unselected
    // draft's, and the × sits over that faded end.
    await expect(page.getByTestId(`sidebar-task-link-${middle.id}`)).toHaveClass(/task-sel/);
    const titleRight = async (task: Draft) =>
      page
        .getByTestId(`sidebar-task-link-${task.id}`)
        .locator(".row-title-cover")
        .evaluate((el) => el.getBoundingClientRect().right);
    expect(await titleRight(middle)).toBeCloseTo(await titleRight(oldest), 0);
    await pressArchive(page, middle);
    await expect(page).toHaveURL(taskUrl(slug, oldest), { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`sidebar-task-link-${middle.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
  });

  test("× on a row that is not open keeps the open task", async ({ page }) => {
    const { slug, drafts } = await projectWithDrafts(2);
    const [older, newer] = drafts as [Draft, Draft];
    await openTask(page, newer);
    await pressArchive(page, older);
    await expect(page.getByTestId(`sidebar-task-link-${older.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect(page).toHaveURL(taskUrl(slug, newer));
  });

  test("a second archive before the first answers skips the first", async ({ page }) => {
    // Rows: [newer, older]. Archive open `newer`, land on `older`, archive it
    // while `newer`'s archive is still held: no task is left.
    const { slug, drafts } = await projectWithDrafts(2);
    const [older, newer] = drafts as [Draft, Draft];
    await openTask(page, newer);
    const gate = await gateCommandProcedure(page, "task.updateStatus");
    try {
      await pressArchive(page, newer);
      await expect(page).toHaveURL(taskUrl(slug, older), { timeout: UI_TIMEOUT });
      await pressArchive(page, older);
      await expect(page).toHaveURL(managerUrl(slug), { timeout: UI_TIMEOUT });
      gate.release();
      await expect(page.getByTestId(`sidebar-task-link-${newer.id}`)).toHaveCount(0, {
        timeout: UI_TIMEOUT,
      });
      await expect(page.getByTestId(`sidebar-task-link-${older.id}`)).toHaveCount(0, {
        timeout: UI_TIMEOUT,
      });
      await expect(page).toHaveURL(managerUrl(slug));
    } finally {
      await gate.dispose();
    }
  });

  test("dropping the open draft on the archive button opens the row below it", async ({ page }) => {
    const { projectId, slug, drafts } = await projectWithDrafts(3);
    const [oldest, middle, newest] = drafts as [Draft, Draft, Draft];
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: newest.id,
      preset: "closed_success",
    });
    await openTask(page, middle);
    await dropOnArchive(page, projectId, middle);
    await expect(page).toHaveURL(taskUrl(slug, oldest), { timeout: UI_TIMEOUT });
  });

  test("the first archive drop of a project shows the button for the drag", async ({ page }) => {
    const { projectId, drafts } = await projectWithDrafts(2, { keepOnboarding: true });
    const [older, newer] = drafts as [Draft, Draft];
    await openTask(page, newer);
    const archive = page.getByTestId(`sidebar-done-toggle-${projectId}`);
    // Nothing archived yet: no button at rest, even under the pointer.
    await hoverProjectRow(page, projectId);
    await expect(archive).toHaveCount(0);
    await dropOnArchive(page, projectId, older);
    await expect(page.getByTestId(`sidebar-task-link-${older.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await hoverProjectRow(page, projectId);
    await expect(archive).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(archive).toHaveText("1");
    await expect(archive).toHaveAttribute("aria-pressed", "false");
  });

  test("setup view Archive on the open draft opens the row below it", async ({ page }) => {
    // Rows run newest first: [2, 1, 0].
    const { slug, drafts } = await projectWithDrafts(3);
    const [oldest, middle] = drafts as [Draft, Draft, Draft];
    await openTask(page, middle);
    await pressSetupArchive(page);
    await expect(page).toHaveURL(taskUrl(slug, oldest), { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`sidebar-task-link-${middle.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
  });

  test("setup view Archive skips a sidebar archive still in flight", async ({ page }) => {
    // Rows: [newer, older]. × on open `newer` lands on `older`; its setup
    // Archive, pressed while `newer`'s archive is still held, leaves no task.
    const { slug, drafts } = await projectWithDrafts(2);
    const [older, newer] = drafts as [Draft, Draft];
    await openTask(page, newer);
    const gate = await gateCommandProcedure(page, "task.updateStatus");
    try {
      await pressArchive(page, newer);
      await expect(page).toHaveURL(taskUrl(slug, older), { timeout: UI_TIMEOUT });
      await pressSetupArchive(page);
      gate.release();
      await expect(page).toHaveURL(managerUrl(slug), { timeout: UI_TIMEOUT });
      await expect(page.getByTestId(`sidebar-task-link-${newer.id}`)).toHaveCount(0, {
        timeout: UI_TIMEOUT,
      });
      await expect(page.getByTestId(`sidebar-task-link-${older.id}`)).toHaveCount(0, {
        timeout: UI_TIMEOUT,
      });
    } finally {
      await gate.dispose();
    }
  });
});

test.describe("Tasks pane: follow-ups under their running task", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }, testInfo) => {
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-fold-${unique}@example.com`,
      password: "password12345",
      handle: `pwfold-${unique}`,
      organizationHandle: `fold-e2e-org-${unique}`,
    });
  });

  test.beforeEach(async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/home`);
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  });

  /** A running parent with a coordinator and two never-started follow-ups. */
  async function runningParentWithFollowUps() {
    const fixture = await projectWithDrafts(1);
    const [parent] = fixture.drafts as [Draft];
    await client.e2e.setTaskStatePreset.mutate({
      projectId: fixture.projectId,
      taskId: parent.id,
      preset: "executing",
    });
    await client.e2e.injectAgent.mutate({
      projectId: fixture.projectId,
      taskId: parent.id,
      roleId: fixture.coordinatorRoleId,
      wireName: "coordinator",
      state: "idle",
    });
    const followUps: (Draft & { title: string })[] = [];
    for (const name of ["Fold me", "Archive me"]) {
      const title = `${name} ${uniqueSuffix()}`;
      const followUp = await fixture.create(title, parent.id);
      await client.e2e.injectSeqArtifact.mutate({
        projectId: fixture.projectId,
        taskId: parent.id,
        title,
        childTask: followUp,
      });
      followUps.push({ ...followUp, title });
    }
    return {
      ...fixture,
      parent,
      followUps: followUps as [Draft & { title: string }, Draft & { title: string }],
    };
  }

  /**
   * Hovers a follow-up once it is nested under its parent. A reload first paints the
   * client cache, which can hold the parent from before its `executing` preset: the
   * follow-ups are flat rows there, and nesting them moves another row under the cursor.
   */
  async function hoverFollowUp(page: Page, projectId: string, followUp: Draft) {
    await expect(
      page
        .getByTestId(`sidebar-upnext-group-${projectId}`)
        .getByTestId(`sidebar-task-link-${followUp.id}`),
    ).toContainText("└", { timeout: UI_TIMEOUT });
    await hoverTaskRow(page, followUp.id);
  }

  test("follow-ups nest under the parent; × archives, fold in archives and tells the coordinator", async ({
    page,
  }) => {
    const { projectId, slug, parent, followUps } = await runningParentWithFollowUps();
    const [foldMe, archiveMe] = followUps;
    await openTask(page, parent);

    const upNext = page.getByTestId(`sidebar-upnext-group-${projectId}`);
    for (const followUp of followUps) {
      const row = upNext.getByTestId(`sidebar-task-link-${followUp.id}`);
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(row).toContainText("└");
      await expect(row).toContainText(`#${String(followUp.number)}`);
    }
    // Parent first, then its follow-ups newest first.
    const order = await upNext
      .locator('[data-testid^="sidebar-task-link-"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid")));
    expect(order).toEqual([
      `sidebar-task-link-${parent.id}`,
      `sidebar-task-link-${archiveMe.id}`,
      `sidebar-task-link-${foldMe.id}`,
    ]);

    await pressArchive(page, archiveMe);
    await expect(page.getByTestId(`sidebar-task-link-${archiveMe.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect(page).toHaveURL(taskUrl(slug, parent));

    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    try {
      await hoverTaskRow(page, foldMe.id);
      const foldIn = page.getByTestId(`sidebar-task-fold-in-${foldMe.id}`);
      await expect(foldIn).toHaveAttribute("title", `Fold into #${String(parent.number)}`);
      await foldIn.click();
      // Hidden while the command is still the browser's.
      await expect(page.getByTestId(`sidebar-task-link-${foldMe.id}`)).toHaveCount(0, {
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => gate.calls.length, { timeout: UI_TIMEOUT }).toBe(1);
      expect(gate.calls[0]?.input).toMatchObject({
        taskId: parent.id,
        foldInTaskId: foldMe.id,
      });
      gate.release();
    } finally {
      await gate.dispose();
    }
    await expect
      .poll(
        async () => {
          const entity = await client.task.entity.query({ projectId, id: foldMe.id });
          return entity ? `${entity.phase}:${String(entity.outcome)}` : "missing";
        },
        { timeout: UI_TIMEOUT },
      )
      .toBe("closed:abandoned");
    await expect(
      page.getByText(`unc://${slug}/task/${String(foldMe.number)}`, { exact: false }).first(),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`sidebar-task-link-${foldMe.id}`)).toHaveCount(0);

    // Both cancelled subtasks read crossed out in the parent's right sidebar.
    for (const followUp of followUps) {
      const row = page.locator("button.sb-row", { hasText: followUp.title });
      await expect(row).toHaveAttribute("aria-label", /^Subtask( #\d+)?: .* \(cancelled\)$/, {
        timeout: UI_TIMEOUT,
      });
      await expect(row.locator("span.line-through")).toHaveText(followUp.title, {
        timeout: UI_TIMEOUT,
      });
    }
  });

  test("a pending row's trailing spinner takes the hover overlay out of layout", async ({
    page,
  }) => {
    // Stands in for `LinkPendingDot`: the rule keys on the marker, not on a live navigation.
    const markPending = async (taskId: string) => {
      await page.getByTestId(`sidebar-task-link-${taskId}`).evaluate((link) => {
        const marker = document.createElement("span");
        marker.setAttribute("data-link-pending", "");
        link.append(marker);
      });
    };
    const expectHiddenWhileHoveredAndFocused = async (taskId: string, testIds: string[]) => {
      await hoverTaskRow(page, taskId);
      await page.getByTestId(`sidebar-task-link-${taskId}`).focus();
      for (const testId of testIds) await expect(page.getByTestId(testId)).toBeHidden();
    };

    const { drafts } = await projectWithDrafts(2);
    const [draft, open] = drafts as [Draft, Draft];
    await openTask(page, open);
    await hoverTaskRow(page, draft.id);
    await expect(page.getByTestId(`sidebar-task-archive-${draft.id}`)).toBeVisible();
    await markPending(draft.id);
    await expectHiddenWhileHoveredAndFocused(draft.id, [`sidebar-task-archive-${draft.id}`]);

    const { projectId, parent, followUps } = await runningParentWithFollowUps();
    const [nested] = followUps;
    await openTask(page, parent);
    await hoverFollowUp(page, projectId, nested);
    await expect(page.getByTestId(`sidebar-task-fold-in-${nested.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await markPending(nested.id);
    await expectHiddenWhileHoveredAndFocused(nested.id, [
      `sidebar-task-fold-in-${nested.id}`,
      `sidebar-task-archive-${nested.id}`,
    ]);
  });

  test("setup view Archive skips follow-ups whose fold-in is still held", async ({ page }) => {
    const { projectId, slug, create, parent, followUps } = await runningParentWithFollowUps();
    const draft = await create(`Unrelated draft ${uniqueSuffix()}`);
    await openTask(page, draft);
    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    try {
      for (const followUp of followUps) {
        await hoverFollowUp(page, projectId, followUp);
        await page.getByTestId(`sidebar-task-fold-in-${followUp.id}`).click();
        await expect(page.getByTestId(`sidebar-task-link-${followUp.id}`)).toHaveCount(0, {
          timeout: UI_TIMEOUT,
        });
      }
      // The parent's commands send one at a time: the first is held at the
      // gate and the second waits queued behind it, both still the browser's.
      await expect.poll(() => gate.calls.length, { timeout: UI_TIMEOUT }).toBe(1);
      // Both follow-ups are on their way out, so the parent is the only target.
      await pressSetupArchive(page);
      await expect(page).toHaveURL(taskUrl(slug, parent), { timeout: UI_TIMEOUT });
    } finally {
      await gate.dispose();
    }
  });

  test("a follow-up becomes a plain draft once its parent closes", async ({ page }) => {
    const { projectId, create, parent, followUps } = await runningParentWithFollowUps();
    const [followUp] = followUps;
    // Closing the routed task selects Archive, which does not show live drafts.
    await openTask(page, await create(`Unrelated draft ${uniqueSuffix()}`));
    const upNext = page.getByTestId(`sidebar-upnext-group-${projectId}`);
    const rowId = `sidebar-task-link-${followUp.id}`;
    await expect(upNext.getByTestId(rowId)).toContainText("└", { timeout: UI_TIMEOUT });
    await client.e2e.closeRunningTaskWithSuccess.mutate({ projectId, taskId: parent.id });
    const draft = page.getByTestId(`sidebar-unlabeled-group-${projectId}`).getByTestId(rowId);
    await expect(draft).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(draft).not.toContainText("└");
    await expect(page.getByTestId(`sidebar-task-fold-in-${followUp.id}`)).toHaveCount(0);
  });
});
