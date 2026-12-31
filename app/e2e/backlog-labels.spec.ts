import { installSignalGate, publishUserSignal } from "./helpers/remote-fixtures";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { openQuickCreate } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { stableCentre } from "./helpers/touch";
import { createTrpcClient } from "./helpers/trpc-client";
import { createE2eMcpClient } from "./helpers/mcp";
import { unroute } from "./helpers/routes";

/**
 * The Tasks pane's backlog: label groups that a row is dragged between, a
 * collapsed label's count, unseen drafts, and the related chain in a row's
 * tooltip.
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
/** Lets a write's settling refetch reach the persisted cache before a reload. */
const SETTLE_MS = 800;

let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
let client: ReturnType<typeof createTrpcClient>;
let projectId = "";
let projectSlug = "";
/** A second project of the account, for references that cross projects. */
let other = { projectId: "", slug: "", workflowId: "", coordinatorRoleId: "" };
let workflowId = "";
let homeCoordinatorRoleId = "";
let infraId = "";
let emptyId = "";
const ids = { loose: "", infra: "", grandparent: "", parent: "", child: "" };
let looseNumber = 0;
let childNumber = 0;
/** A second member of the account, for edits made by someone else. */
let peer = { email: "", password: "password12345" };
const titles = { grandparent: "", parent: "", child: "" };

/** Ids of the task rows rendered inside a sidebar element, top to bottom. */
async function rowsIn(page: Page, testId: string): Promise<string[]> {
  const group = page.getByTestId(testId);
  if ((await group.count()) === 0) return [];
  return group
    .locator('[data-testid^="sidebar-task-link-"]')
    .evaluateAll((els) =>
      els.map((el) => (el.getAttribute("data-testid") ?? "").replace("sidebar-task-link-", "")),
    );
}

/**
 * Drag row `taskId` with the mouse and release it over row `overTaskId`.
 *
 * The target is measured after the drag starts: an empty Up next opens its drop
 * area then, and every row below it moves down.
 */
async function dragRowOnto(page: Page, taskId: string, overTaskId: string): Promise<void> {
  const from = await stableCentre(page.getByTestId(`sidebar-task-link-${taskId}`), taskId);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y - 12, { steps: 4 });
  await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toHaveAttribute(
    "data-dragging",
    /.*/,
  );
  const to = await stableCentre(page.getByTestId(`sidebar-task-link-${overTaskId}`), overTaskId);
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

async function openPane(page: Page): Promise<void> {
  await loginViaApi(page, { email: seed.email, password: seed.password });
  await gotoResolved(page, `${projectBaseURL()}/api/go/project/${projectId}`);
  await suppressToastPointerEvents(page);
  await expect(page.getByTestId(`sidebar-task-link-${ids.loose}`)).toBeVisible({
    timeout: UI_TIMEOUT,
  });
}

/** Pause the page clock; the target leaves room for the round trip. */
async function pauseClock(page: Page): Promise<void> {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
}

/**
 * Hold every tRPC read of `taskId`'s metadata slice, batched or not, until
 * `release()`.
 */
async function gateTaskMetaSlice(page: Page, taskId: string): Promise<{ release: () => void }> {
  const { promise: released, resolve } = Promise.withResolvers<undefined>();
  await page.route(
    (url) =>
      url.pathname.startsWith("/api/trpc/") &&
      url.pathname.includes("task.taskMetaSlice") &&
      decodeURIComponent(url.search).includes(taskId),
    async (route) => {
      await released;
      await route.continue();
    },
  );
  return {
    release: () => {
      resolve(undefined);
    },
  };
}

/**
 * Hold the first `task.update` request before it reaches the server until
 * `release()`; `captured` settles once it is held. Later requests never
 * reach the server.
 */
async function gateTaskUpdate(
  page: Page,
): Promise<{ captured: Promise<undefined>; release: () => void }> {
  const { promise: released, resolve } = Promise.withResolvers<undefined>();
  const captured = Promise.withResolvers<undefined>();
  const never = new Promise<undefined>(() => undefined);
  let held = 0;
  await page.route(/\/api\/trpc\/[^?]*task\.update/, async (route) => {
    held += 1;
    if (held > 1) {
      await never;
      return;
    }
    captured.resolve(undefined);
    await released;
    await route.continue();
  });
  return {
    captured: captured.promise,
    release: () => {
      resolve(undefined);
    },
  };
}

/** Toggle to the brief and back, remounting the Details editor. */
async function remountDetails(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Show original brief" }).click();
  await expect(page.getByTestId("task-setup-brief-drop")).toBeVisible({ timeout: UI_TIMEOUT });
  await page.getByRole("button", { name: "Show details" }).click();
}

/** A project with a coordinator-only workflow. */
async function createProjectWithCoordinator(prefix: string, withRepo = true) {
  const projectInput = { accountId: seed.organizationId, slug: `${prefix}-${uniqueSuffix()}` };
  const project = withRepo
    ? await client.e2e.seedRepositoryProject.mutate({
        ...projectInput,
        repo: {
          repoUrl: "https://github.com/torvalds/linux",
          defaultBranch: "master",
          gitProvider: "github",
          forgeRepoId: "1",
        },
      })
    : await client.projectRemotes.createForAccount.mutate(projectInput);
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
  return {
    projectId: project.id,
    slug: project.slug,
    workflowId: workflow.id,
    coordinatorRoleId: coordinator.id,
  };
}

/** Drag sidebar row `taskId` onto project `targetProjectId`'s header and drop it there. */
async function dragRowToProject(page: Page, taskId: string, targetProjectId: string) {
  const row = page.getByTestId(`sidebar-task-link-${taskId}`);
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeInViewport({ ratio: 1 });
  const from = await stableCentre(row, taskId);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y - 12, { steps: 4 });
  await expect(row).toHaveAttribute("data-dragging", /.*/);
  const header = page.getByTestId(`sidebar-project-link-${targetProjectId}`);
  await expect(header).toBeInViewport();
  const to = await stableCentre(header, targetProjectId);
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await expect(page.getByTestId(`sidebar-project-drop-${targetProjectId}`)).toHaveAttribute(
    "data-drop-target",
    "",
  );
  await page.mouse.up();
}

/** Edit a task as the account's second member, through its own session. */
async function editAsPeer(
  browser: Browser,
  patch: { taskId: string; brief?: string; content?: string; title?: string },
): Promise<void> {
  const peerContext = await browser.newContext({ baseURL: projectBaseURL() });
  try {
    const peerPage = await peerContext.newPage();
    await loginViaApi(peerPage, peer);
    const peerCookies = await peerContext.cookies();
    const peerClient = createTrpcClient(
      projectBaseURL(),
      peerCookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    await peerClient.task.update.mutate({ projectId, ...patch });
  } finally {
    await peerContext.close();
  }
}

/**
 * Open draft `taskId`, leave it for the child task, let `edit` change it
 * elsewhere, then come back to it.
 */
async function reopenAfterOutsideEdit(
  page: Page,
  {
    taskId,
    number,
    field,
    before,
    after,
    edit,
    ownEdit,
  }: {
    taskId: string;
    number: number;
    field: string;
    before: string;
    after: string;
    edit: () => Promise<void>;
    /** Typed into the field on the first visit, before leaving it. */
    ownEdit?: string;
  },
): Promise<void> {
  await openPane(page);
  const row = page.getByTestId(`sidebar-task-link-${taskId}`);
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/${String(number)}$`), { timeout: UI_TIMEOUT });
  await expect(page.getByTestId(field)).toContainText(before, { timeout: UI_TIMEOUT });
  if (ownEdit !== undefined) {
    // The viewer types too; leaving the field saves it.
    const editor = page.getByTestId(field).locator(".ProseMirror");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(ownEdit);
    await expect(page.getByTestId(field)).toContainText(ownEdit);
  }

  await page.getByTestId(`sidebar-task-link-${ids.child}`).click();
  await expect(page).toHaveURL(new RegExp(`/${String(childNumber)}$`), { timeout: UI_TIMEOUT });
  await edit();
  // The edit reached this tab: the row is bold before the page reopens.
  await expect(row.locator("[data-unseen]")).toHaveCount(1, { timeout: UI_TIMEOUT });

  await row.click();
  await expect(page).toHaveURL(new RegExp(`/${String(number)}$`), { timeout: UI_TIMEOUT });
  await expect(page.getByTestId(field)).toContainText(after, { timeout: UI_TIMEOUT });
  await expect(page.getByTestId(field)).not.toContainText(before);
}

test.describe("Tasks pane: labels, unseen drafts, related chain", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-labels-${unique}@example.com`,
      password: "password12345",
      handle: `pwlabels-${unique}`,
      organizationHandle: `labels-e2e-org-${unique}`,
    });
  });

  test("setup: labels, drafts, and a related chain of two archived tasks", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/home`);
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const home = await createProjectWithCoordinator("labels");
    projectId = home.projectId;
    projectSlug = home.slug;
    workflowId = home.workflowId;
    homeCoordinatorRoleId = home.coordinatorRoleId;
    other = await createProjectWithCoordinator("labels-other");
    await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId: 8724,
      targetLogin: "move",
      targetType: "Organization",
      repositorySelection: "selected",
      repositories: ["move/demo"],
      state: "active",
      pushReady: true,
    });

    infraId = (
      await client.taskLabel.create.mutate({
        projectId,
        name: "Infra",
        description: "Build and deploy work",
      })
    ).id;
    emptyId = (
      await client.taskLabel.create.mutate({
        projectId,
        name: "Empty",
        description: "Nothing is filed here",
      })
    ).id;

    const create = async (title: string, relatedTaskId?: string) =>
      client.task.create.mutate({
        projectId,
        workflowId,
        slug: `labels-${uniqueSuffix()}`,
        title,
        content: title,
        requirePlanApproval: false,
        deliverable: "answer",
        relatedTaskId,
      });

    titles.grandparent = `Grandparent ${uniqueSuffix()}`;
    const grandparent = await create(titles.grandparent);
    titles.parent = `Parent ${uniqueSuffix()}`;
    const parent = await create(titles.parent, grandparent.id);
    titles.child = `Child ${uniqueSuffix()}`;
    const child = await create(titles.child, parent.id);
    for (const archived of [grandparent, parent]) {
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: archived.id,
        preset: "closed_success",
      });
    }
    const loose = await create(`Loose draft ${uniqueSuffix()}`);
    const infra = await create(`Infra draft ${uniqueSuffix()}`);
    await client.task.setLabel.mutate({ projectId, taskId: infra.id, labelId: infraId });

    Object.assign(ids, {
      loose: loose.id,
      infra: infra.id,
      grandparent: grandparent.id,
      parent: parent.id,
      child: child.id,
    });
    looseNumber = loose.number;
    childNumber = child.number;

    const peerHandle = `peer${uniqueSuffix()}`;
    peer = { email: `${peerHandle}@example.com`, password: "password12345" };
    await client.e2e.seedCollidingGitEmailMember.mutate({
      handle: peerHandle,
      email: peer.email,
      // Unique, so no duplicate-git-email notice shifts this account's layout.
      gitEmail: `git-${peerHandle}@example.com`,
    });
  });

  test("dragging a row between groups sets and clears its label", async ({ page }) => {
    await openPane(page);
    const unlabeled = `sidebar-unlabeled-group-${projectId}`;
    const infraGroup = `sidebar-label-group-${infraId}`;
    expect(await rowsIn(page, unlabeled)).toContain(ids.loose);
    expect(await rowsIn(page, infraGroup)).toEqual([ids.infra]);

    await dragRowOnto(page, ids.loose, ids.infra);
    await expect
      .poll(async () => rowsIn(page, infraGroup), { timeout: UI_TIMEOUT })
      .toEqual([ids.infra, ids.loose]);
    await expect
      .poll(async () => (await client.task.entity.query({ projectId, id: ids.loose }))?.labelId)
      .toBe(infraId);

    await dragRowOnto(page, ids.loose, ids.child);
    await expect
      .poll(async () => rowsIn(page, unlabeled), { timeout: UI_TIMEOUT })
      .toContain(ids.loose);
    expect(await rowsIn(page, infraGroup)).toEqual([ids.infra]);
    await expect
      .poll(async () => (await client.task.entity.query({ projectId, id: ids.loose }))?.labelId)
      .toBeNull();
  });

  test("dragging a draft onto another project moves it there", async ({ page }) => {
    const marker = `Moved draft ${uniqueSuffix()}`;
    // Two backslashes store as one: the move must not normalize that again.
    const draft = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: `${marker} matches a\\\\.b`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await openPane(page);
    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    const from = await stableCentre(page.getByTestId(`sidebar-task-link-${draft.id}`), draft.id);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x, from.y - 12, { steps: 4 });
    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toHaveAttribute(
      "data-dragging",
      /.*/,
    );
    const header = page.getByTestId(`sidebar-project-link-${other.projectId}`);
    const to = await stableCentre(header, other.projectId);
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await expect(page.getByTestId(`sidebar-project-drop-${other.projectId}`)).toHaveAttribute(
      "data-drop-target",
      "",
    );
    const arrived = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let reads = 0;
    let creates = 0;
    await page.route("**/api/trpc/**", async (route) => {
      const url = decodeURIComponent(route.request().url());
      if (url.includes("task.createQuick")) creates++;
      if (url.includes("project.get") && url.includes(other.projectId) && ++reads === 1) {
        const response = await route.fetch();
        arrived.resolve(undefined);
        await release.promise;
        return route.fulfill({ response });
      }
      return route.continue();
    });
    try {
      await page.mouse.up();
      await arrived.promise;
      const flush = page.waitForRequest((r) => r.url().includes("project.list"));
      await publishUserSignal(page, { kind: "projectChanged", projectId: other.projectId });
      await flush;
      expect(creates).toBe(0);
    } finally {
      release.resolve(undefined);
    }

    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect
      .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.state)
      .toMatchObject({ phase: "closed", outcome: "abandoned" });
    const findMoved = async () =>
      (await client.task.list.query({ projectId: other.projectId })).find(
        (task) => task.briefExcerpt?.includes(marker) === true,
      );
    await expect.poll(findMoved, { timeout: UI_TIMEOUT }).toMatchObject({ labelId: null });
    const moved = await findMoved();
    const copy = await client.task.get.query({
      projectId: other.projectId,
      id: moved?.id ?? "missing",
    });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(creates).toBe(1);
    await expect(page.getByText("Could not move task")).toHaveCount(0);
    expect(copy?.workflowId).toBe(other.workflowId);
    expect(copy?.brief).toBe(`${marker} matches a\\.b`);
    expect((await client.task.get.query({ projectId, id: draft.id }))?.brief).toBe(copy?.brief);
    await expect(
      page
        .getByTestId(`sidebar-unlabeled-group-${other.projectId}`)
        .getByTestId(`sidebar-task-link-${moved?.id ?? "missing"}`),
    ).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("a collab draft drags to another project and back, staying collab", async ({ page }) => {
    const collabIn = async (target: string, coordinatorRoleId: string) => {
      const workflow = await client.workflow.create.mutate({
        projectId: target,
        name: `Chat-${uniqueSuffix()}`,
        coordinatorRoleId,
        roleIds: [],
        isCollabWorkflow: true,
      });
      if (!workflow) throw new Error("Failed to create collab workflow");
      return workflow.id;
    };
    const homeCollab = await collabIn(projectId, homeCoordinatorRoleId);
    const otherCollab = await collabIn(other.projectId, other.coordinatorRoleId);
    const marker = `Collab round trip ${uniqueSuffix()}`;
    const draft = await client.task.createQuick.mutate({
      projectId,
      workflowId: homeCollab,
      brief: marker,
      deliverable: "answer",
    });
    // The source row is abandoned and leaves the list; the copy is the other row.
    const findCopy = async (target: string, sourceId: string) =>
      (await client.task.list.query({ projectId: target })).find(
        (task) => task.briefExcerpt?.includes(marker) === true && task.id !== sourceId,
      );
    await openPane(page);

    await dragRowToProject(page, draft.id, other.projectId);
    await expect
      .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.state, {
        timeout: UI_TIMEOUT,
      })
      .toMatchObject({ phase: "closed", outcome: "abandoned" });
    await expect
      .poll(() => findCopy(other.projectId, draft.id), { timeout: UI_TIMEOUT })
      .toBeTruthy();
    const there = await findCopy(other.projectId, draft.id);
    const thereTask = await client.task.get.query({
      projectId: other.projectId,
      id: there?.id ?? "missing",
    });
    expect(thereTask).toMatchObject({
      kind: "collab",
      workflowId: otherCollab,
      requirePlanApproval: false,
      brief: marker,
    });

    await dragRowToProject(page, there?.id ?? "missing", projectId);
    await expect
      .poll(
        async () =>
          (await client.task.get.query({ projectId: other.projectId, id: there?.id ?? "missing" }))
            ?.state,
        { timeout: UI_TIMEOUT },
      )
      .toMatchObject({ phase: "closed", outcome: "abandoned" });
    await expect.poll(() => findCopy(projectId, draft.id), { timeout: UI_TIMEOUT }).toBeTruthy();
    const back = await findCopy(projectId, draft.id);
    expect(await client.task.get.query({ projectId, id: back?.id ?? "missing" })).toMatchObject({
      kind: "collab",
      workflowId: homeCollab,
      brief: marker,
    });
  });

  test("an edit landing between the move's read and its cancel keeps the source and drops the copy", async ({
    page,
  }) => {
    const marker = `Contended move ${uniqueSuffix()}`;
    const draft = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: marker,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const read = await client.task.get.query({ projectId, id: draft.id });
    if (!read) throw new Error("draft missing");
    const edited = `${marker} edited elsewhere`;
    // Another tab saves the source after the move read it, just before the
    // move's cancel of the source reaches the server.
    const witness = Promise.withResolvers<string>();
    const cleanup = Promise.withResolvers<string>();
    const statusRoute = /\/api\/trpc\/[^?]*task\.updateStatus/;
    await page.route(statusRoute, async (route) => {
      const body = route.request().postData() ?? "";
      if (body.includes("expectedSource")) {
        await client.task.update.mutate({ projectId, taskId: draft.id, brief: edited });
        witness.resolve(body);
      } else if (body.includes(other.projectId)) cleanup.resolve(body);
      await route.continue();
    });
    try {
      await openPane(page);
      await dragRowToProject(page, draft.id, other.projectId);
      const sent = await witness.promise;
      expect(/"textSeq":(\d+)/.exec(sent)?.[1]).toBe(String(read.textSeq));
      await expect(page.getByText("It changed during the move")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
    } finally {
      await unroute(page, statusRoute);
    }

    const source = await client.task.get.query({ projectId, id: draft.id });
    expect(source?.state.phase).toBe("setup");
    expect(source?.brief).toBe(edited);
    // The conflict abandons the copy the move created in the destination.
    const copyId = /"id":"([^"]+)"/.exec(await cleanup.promise)?.[1];
    expect(copyId).toBeTruthy();
    expect(copyId).not.toBe(draft.id);
    expect(
      await client.task.get.query({ projectId: other.projectId, id: copyId ?? "missing" }),
    ).toMatchObject({
      brief: marker,
      state: { phase: "closed", outcome: "abandoned" },
    });
    await expect(page.getByTestId(`sidebar-task-link-${draft.id}`)).toBeVisible();
  });

  test("a collapsed label shows its count, and an empty label is hidden", async ({ page }) => {
    await openPane(page);
    await expect(page.getByTestId(`sidebar-label-divider-${emptyId}`)).toHaveCount(0);

    const divider = page.getByTestId(`sidebar-label-divider-${infraId}`);
    await expect(divider).toHaveAttribute("aria-expanded", "true");
    await divider.click();
    await expect(divider).toHaveAttribute("aria-expanded", "false");
    await expect(divider).toHaveText(/Infra 1$/i);
    await expect(page.getByTestId(`sidebar-task-link-${ids.infra}`)).toHaveCount(0);

    await page.waitForTimeout(SETTLE_MS);
    await page.reload();
    await expect(page.getByTestId(`sidebar-label-divider-${infraId}`)).toHaveAttribute(
      "aria-expanded",
      "false",
      { timeout: UI_TIMEOUT },
    );

    await page.getByTestId(`sidebar-label-divider-${infraId}`).click();
    await expect(page.getByTestId(`sidebar-task-link-${ids.infra}`)).toBeVisible();
  });

  test("a draft another member edited is bold until its page is opened", async ({
    page,
    browser,
  }) => {
    await editAsPeer(browser, {
      taskId: ids.loose,
      title: `Loose draft renamed ${uniqueSuffix()}`,
    });
    await openPane(page);
    const unseen = page.getByTestId(`sidebar-task-link-${ids.loose}`).locator("[data-unseen]");
    await expect(unseen).toHaveCount(1, { timeout: UI_TIMEOUT });

    await page.getByTestId(`sidebar-task-link-${ids.loose}`).click();
    await expect(page).toHaveURL(new RegExp(`/${String(looseNumber)}$`), { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0, { timeout: UI_TIMEOUT });

    await page.waitForTimeout(SETTLE_MS);
    await page.reload();
    await expect(page.getByTestId(`sidebar-task-link-${ids.loose}`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(unseen).toHaveCount(0);
  });

  test("a brief an agent rewrote in another project shows the edit when reopened", async ({
    page,
  }) => {
    // The reported writer: the coordinator of the task the draft follows up,
    // through MCP `update_task`. The draft lives in a project other than the
    // page the edit lands on.
    const parent = await client.task.create.mutate({
      projectId: other.projectId,
      workflowId: other.workflowId,
      slug: `labels-${uniqueSuffix()}`,
      title: `Brief parent ${uniqueSuffix()}`,
      content: "Spins off a draft and rewrites its brief.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.injectAgent.mutate({
      projectId: other.projectId,
      taskId: parent.id,
      roleId: other.coordinatorRoleId,
      wireName: "coordinator",
    });
    const mcp = await createE2eMcpClient(projectBaseURL(), {
      projectId: other.projectId,
      task: `task_${String(parent.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const before = `Brief first written ${uniqueSuffix()}`;
    const draft = await client.task.createQuick.mutate({
      projectId: other.projectId,
      workflowId: other.workflowId,
      // Shaped like a real brief: a file pill, a double space before a dash,
      // a bare task ref and a second paragraph.
      brief:
        `${before} [image.png](file:///tmp/upload/image.png)  - tooltips, setup view, chips, etc\n\n` +
        `also a side job: unc://${other.slug}/task/${String(parent.number)} *keeps* _this_`,
      relatedTaskId: parent.id,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const after = `Brief rewritten elsewhere ${uniqueSuffix()}`;
    await reopenAfterOutsideEdit(page, {
      taskId: draft.id,
      number: draft.number,
      field: "task-setup-brief-drop",
      before,
      after,
      ownEdit: ` typed here ${uniqueSuffix()}`,
      edit: async () => {
        await mcp.callToolText("update_task", {
          task_id: `unc://${other.slug}/task/${String(draft.number)}`,
          brief: after,
        });
      },
    });
  });

  test("details edited elsewhere while another task is open show the edit when reopened", async ({
    page,
    browser,
  }) => {
    const before = `Details first written ${uniqueSuffix()}`;
    const draft = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `labels-${uniqueSuffix()}`,
      title: `Details draft ${uniqueSuffix()}`,
      content: before,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const after = `Details rewritten elsewhere ${uniqueSuffix()}`;
    await reopenAfterOutsideEdit(page, {
      taskId: draft.id,
      number: draft.number,
      field: "task-setup-content",
      before,
      after,
      edit: () => editAsPeer(browser, { taskId: draft.id, content: after }),
    });
  });

  // A text that ends in a list is padded with a trailing paragraph when the
  // editor mounts, and that padding reaches `onChange` as the stored text in
  // the editor's own Markdown. It must not become a draft that hides the next
  // server value.
  for (const target of [
    { name: "brief", field: "task-setup-brief-drop", typeOnReopen: false },
    { name: "details", field: "task-setup-content", typeOnReopen: false },
    { name: "brief", field: "task-setup-brief-drop", typeOnReopen: true },
    { name: "details", field: "task-setup-content", typeOnReopen: true },
  ] as const) {
    const outcome = target.typeOnReopen
      ? "keeps typing on the reopened field over the refetch"
      : "shows the edit when reopened from a stale cache";
    test(`${target.name} edited here ${outcome}`, async ({ page }) => {
      const stale = `Stale ${target.name} ${uniqueSuffix()}`;
      const text = `${stale}\n\n- first item\n- second item`;
      const draft =
        target.name === "brief"
          ? await client.task.createQuick.mutate({
              projectId,
              workflowId,
              brief: text,
              requirePlanApproval: false,
              deliverable: "answer",
            })
          : await client.task.create.mutate({
              projectId,
              workflowId,
              slug: `labels-${uniqueSuffix()}`,
              title: `Stale details ${uniqueSuffix()}`,
              content: text,
              requirePlanApproval: false,
              deliverable: "answer",
            });
      await page.clock.install({ time: new Date() });
      await openPane(page);
      const row = page.getByTestId(`sidebar-task-link-${draft.id}`);
      const field = page.getByTestId(target.field);
      await row.click();
      await expect(page).toHaveURL(new RegExp(`/${String(draft.number)}$`), {
        timeout: UI_TIMEOUT,
      });
      await expect(field).toContainText(stale, { timeout: UI_TIMEOUT });

      // From here on the draft's metadata slice cannot refresh: the edit's
      // change frame, a warm-up read and the reopen all wait on this gate.
      const metaGate = await gateTaskMetaSlice(page, draft.id);
      const typed = ` typed ${uniqueSuffix()}`;
      await field.locator(".ProseMirror").click();
      await page.keyboard.press("ControlOrMeta+Home");
      await page.keyboard.press("End");
      await page.keyboard.type(typed);
      await expect(field).toContainText(typed);

      await page.getByTestId(`sidebar-task-link-${ids.child}`).click();
      await expect(page).toHaveURL(new RegExp(`/${String(childNumber)}$`), {
        timeout: UI_TIMEOUT,
      });
      await expect
        .poll(
          async () => {
            const saved = await client.task.get.query({ projectId, id: draft.id });
            return target.name === "brief" ? saved?.brief : saved?.content;
          },
          { timeout: UI_TIMEOUT },
        )
        .toContain(typed.trim());

      await row.click();
      await expect(page).toHaveURL(new RegExp(`/${String(draft.number)}$`), {
        timeout: UI_TIMEOUT,
      });
      await expect(field).toContainText(stale, { timeout: UI_TIMEOUT });
      await expect(field).not.toContainText(typed);
      // The mount padding's change flush runs against the stale text.
      await pauseClock(page);
      await page.clock.runFor(500);
      if (!target.typeOnReopen) {
        await page.clock.resume();
        metaGate.release();
        await expect(field).toContainText(typed, { timeout: UI_TIMEOUT });
        await page.unrouteAll({ behavior: "ignoreErrors" });
        return;
      }

      // Typing the refetch lands on before the editor reports it stays.
      const late = ` late ${uniqueSuffix()}`;
      await field.locator(".ProseMirror").click();
      await page.keyboard.press("ControlOrMeta+Home");
      await page.keyboard.press("End");
      await page.keyboard.type(late);
      const refetched = page.waitForResponse(
        (response) =>
          response.url().includes("task.taskMetaSlice") &&
          decodeURIComponent(response.url()).includes(draft.id),
        { timeout: UI_TIMEOUT },
      );
      metaGate.release();
      await refetched;
      // Lets the query notify its observers, still inside the change window.
      await page.clock.runFor(1);
      await expect(field).toContainText(late);
      await page.clock.resume();
      await expect(field).toContainText(late);
      await expect(field).not.toContainText(typed);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    });
  }

  /** A draft with both fields, so the setup view shows Details first. */
  async function createDraftWithDetails(details: string): Promise<{ id: string }> {
    const draft = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: `Brief ${uniqueSuffix()}`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.task.update.mutate({ projectId, taskId: draft.id, content: details });
    return draft;
  }

  // The checks after `remountDetails` read the editor's value prop: the
  // retained draft, or the slice without one.
  test("a setup edit typed after the published draft survives its pending save", async ({
    page,
  }) => {
    const base = `Pending base ${uniqueSuffix()}`;
    const draft = await createDraftWithDetails(base);
    await page.clock.install({ time: new Date() });
    await openPane(page);
    await page.getByTestId(`sidebar-task-link-${draft.id}`).click();
    const field = page.getByTestId("task-setup-content");
    await expect(field).toContainText(base, { timeout: UI_TIMEOUT });
    const updateGate = await gateTaskUpdate(page);
    const editor = field.locator(".ProseMirror");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");

    const first = ` first ${uniqueSuffix()}`;
    await pauseClock(page);
    await page.keyboard.type(first);
    await page.clock.runFor(500);
    const second = ` second ${uniqueSuffix()}`;
    await page.keyboard.type(second);
    // Blur inside the change window: the save of the second edit starts
    // before the editor reports it.
    await editor.evaluate((el) => {
      (el as HTMLElement).blur();
    });
    await page.clock.runFor(1);
    await updateGate.captured;
    await page.clock.runFor(500);
    await page.clock.resume();
    // The held save keeps the slice at the base text.
    await remountDetails(page);
    await expect(field).toContainText(`${first}${second}`, { timeout: UI_TIMEOUT });

    updateGate.release();
    await expect
      .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.content, {
        timeout: UI_TIMEOUT,
      })
      .toContain(second.trim());
    await expect(field).toContainText(`${first}${second}`);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("a setup undo during a pending save is kept when the save lands", async ({ page }) => {
    const base = `Undo base ${uniqueSuffix()}`;
    const draft = await createDraftWithDetails(base);
    await page.clock.install({ time: new Date() });
    await openPane(page);
    await page.getByTestId(`sidebar-task-link-${draft.id}`).click();
    const field = page.getByTestId("task-setup-content");
    await expect(field).toContainText(base, { timeout: UI_TIMEOUT });
    const updateGate = await gateTaskUpdate(page);
    await field.locator(".ProseMirror").click();
    await page.keyboard.press("ControlOrMeta+End");

    const added = ` added ${uniqueSuffix()}`;
    await pauseClock(page);
    await page.keyboard.type(added);
    await page.clock.runFor(500);
    // Saves the field; focus stays in the editor.
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.clock.runFor(1);
    await updateGate.captured;
    await page.keyboard.press("ControlOrMeta+z");
    await page.clock.runFor(500);
    await expect(field).not.toContainText(added);

    const sliceRefreshed = page.waitForResponse(
      (response) =>
        response.url().includes("task.taskMetaSlice") &&
        decodeURIComponent(response.url()).includes(draft.id),
      { timeout: UI_TIMEOUT },
    );
    updateGate.release();
    await page.clock.resume();
    await sliceRefreshed;
    await expect
      .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.content)
      .toContain(added.trim());
    await expect(field).toContainText(base);
    await expect(field).not.toContainText(added);
    // The toggle blurs the editor; the gate holds that save, so the slice
    // stays at the saved addition.
    await remountDetails(page);
    await expect(field).toContainText(base, { timeout: UI_TIMEOUT });
    await expect(field).not.toContainText(added);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("a draft renamed here stays not bold when the save answers after a task switch", async ({
    page,
  }) => {
    await openPane(page);
    const looseRow = page.getByTestId(`sidebar-task-link-${ids.loose}`);
    const unseen = looseRow.locator("[data-unseen]");
    await looseRow.click();
    await expect(page).toHaveURL(new RegExp(`/${String(looseNumber)}$`), { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0, { timeout: UI_TIMEOUT });
    const looseEntity = await client.task.entity.query({ projectId, id: ids.loose });
    if (!looseEntity) throw new Error("loose draft entity missing");
    const before = looseEntity.textSeq;

    // The server commits and publishes the edit, but the browser gets the
    // response only on release: the new `textSeq` frame lands first.
    const { promise: released, resolve: release } = Promise.withResolvers<undefined>();
    await page.route(/\/api\/trpc\/[^?]*task\.update/, async (route) => {
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
    });
    const title = `Loose draft own ${uniqueSuffix()}`;
    await page.getByTestId("task-setup-title").fill(title);
    // Leaving the field saves it; the click also switches task.
    await page.getByTestId(`sidebar-task-link-${ids.child}`).click();
    await expect(page).toHaveURL(new RegExp(`/${String(childNumber)}$`), { timeout: UI_TIMEOUT });
    await expect
      .poll(async () => (await client.task.entity.query({ projectId, id: ids.loose }))?.textSeq, {
        timeout: UI_TIMEOUT,
      })
      .toBe(before + 1);
    await expect(looseRow).toContainText(title, { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0);

    release(undefined);
    await page.waitForTimeout(SETTLE_MS);
    await expect(unseen).toHaveCount(0);
    await unroute(page, /\/api\/trpc\/[^?]*task\.update/);

    await page.reload();
    await expect(looseRow).toContainText(title, { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0);
  });

  test("a draft renamed here is not bold when the save response is lost after commit", async ({
    page,
  }) => {
    await openPane(page);
    const looseRow = page.getByTestId(`sidebar-task-link-${ids.loose}`);
    const unseen = looseRow.locator("[data-unseen]");
    await looseRow.click();
    await expect(page).toHaveURL(new RegExp(`/${String(looseNumber)}$`), { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0, { timeout: UI_TIMEOUT });
    const looseEntity = await client.task.entity.query({ projectId, id: ids.loose });
    if (!looseEntity) throw new Error("loose draft entity missing");
    const before = looseEntity.textSeq;

    // The server commits and publishes the edit; the browser never gets the
    // response, so the save ends in an error.
    const { promise: released, resolve: release } = Promise.withResolvers<undefined>();
    await page.route(/\/api\/trpc\/[^?]*task\.update/, async (route) => {
      await route.fetch();
      await released;
      await route.abort();
    });
    const title = `Loose draft lost ${uniqueSuffix()}`;
    await page.getByTestId("task-setup-title").fill(title);
    await page.getByTestId(`sidebar-task-link-${ids.child}`).click();
    await expect(page).toHaveURL(new RegExp(`/${String(childNumber)}$`), { timeout: UI_TIMEOUT });
    await expect
      .poll(async () => (await client.task.entity.query({ projectId, id: ids.loose }))?.textSeq, {
        timeout: UI_TIMEOUT,
      })
      .toBe(before + 1);
    await expect(looseRow).toContainText(title, { timeout: UI_TIMEOUT });
    await expect(unseen).toHaveCount(0);

    release(undefined);
    await page.waitForTimeout(SETTLE_MS);
    await expect(unseen).toHaveCount(0);
    await unroute(page, /\/api\/trpc\/[^?]*task\.update/);
  });

  test("a draft quick-created here is not bold in the open sidebar", async ({ page }) => {
    await openPane(page);
    const title = `Quick draft ${uniqueSuffix()}`;
    await openQuickCreate(page, projectId);
    await page.locator('[contenteditable="true"]').last().click();
    await page.keyboard.type(title);
    await page.getByRole("button", { name: "Create", exact: true }).click();

    const row = page.locator('[data-testid^="sidebar-task-link-"]', { hasText: title });
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    // The sidebar loaded its seen list before the draft existed; the create
    // response patches it, so the row never renders unseen.
    await expect(row.locator("[data-unseen]")).toHaveCount(0);
    await page.waitForTimeout(SETTLE_MS);
    await expect(row.locator("[data-unseen]")).toHaveCount(0);
  });

  test("a row's tooltip lists both archived ancestors with the archive off", async ({ page }) => {
    await openPane(page);
    await expect(page.getByTestId(`sidebar-done-toggle-${projectId}`)).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(page.getByTestId(`sidebar-task-link-${ids.parent}`)).toHaveCount(0);

    await page.getByTestId(`sidebar-task-link-${ids.child}`).hover();
    const tooltip = page.getByTestId(`sidebar-task-tooltip-${ids.child}`);
    await expect(tooltip).toContainText(titles.child, { timeout: UI_TIMEOUT });
    await expect(tooltip.getByTestId(`sidebar-task-tooltip-chain-${ids.parent}`)).toContainText(
      titles.parent,
      { timeout: UI_TIMEOUT },
    );
    await expect(
      tooltip.getByTestId(`sidebar-task-tooltip-chain-${ids.grandparent}`),
    ).toContainText(titles.grandparent);
    // Every line is in the row's own project, so none names a project.
    await expect(tooltip.locator('[data-testid^="related-task-chain-project-"]')).toHaveCount(0);
  });

  test("a task pill into another project names it after its label, a local one does not", async ({
    page,
  }) => {
    const target = await client.task.create.mutate({
      projectId: other.projectId,
      workflowId: other.workflowId,
      slug: `labels-${uniqueSuffix()}`,
      title: `Pill target ${uniqueSuffix()}`,
      content: "Referenced from another project.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const draft = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief:
        `See [Foreign pill](unc://${other.slug}/task/${String(target.number)}) and ` +
        `[Local pill](unc://${projectSlug}/task/${String(childNumber)}).`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await openPane(page);
    await page.getByTestId(`sidebar-task-link-${draft.id}`).click();
    await expect(page).toHaveURL(new RegExp(`/${String(draft.number)}$`), { timeout: UI_TIMEOUT });
    const brief = page.getByTestId("task-setup-brief-drop");
    const foreign = brief.locator("a.md-ref", { hasText: "Foreign pill" });
    const local = brief.locator("a.md-ref", { hasText: "Local pill" });
    await expect(foreign).toHaveAttribute("data-ref-foreign", "", { timeout: UI_TIMEOUT });
    const after = (pill: typeof foreign) =>
      pill.evaluate((el) => getComputedStyle(el, "::after").content);
    expect(await after(foreign)).toBe(`" · ${other.slug}"`);
    // With room on the line the suffix is shown whole: lifting its truncation
    // leaves the pill exactly as wide.
    const width = () => foreign.evaluate((el) => el.getBoundingClientRect().width);
    const shown = await width();
    await page.addStyleTag({
      content:
        "a.md-ref[data-ref-foreign]::after { overflow: visible !important; flex-shrink: 0 !important; }",
    });
    expect(await width()).toBeCloseTo(shown, 1);
    await expect(local).toBeVisible();
    await expect(local).not.toHaveAttribute("data-ref-foreign");
    expect(await after(local)).toBe("none");
  });

  test("label changes made elsewhere reach an open sidebar without a reload", async ({ page }) => {
    await openPane(page);
    const infraDivider = page.getByTestId(`sidebar-label-divider-${infraId}`);
    await expect(infraDivider).toHaveText(/^Infra/i);

    // Another client renames a label, then files a draft under a new one.
    await client.taskLabel.update.mutate({
      projectId,
      id: infraId,
      name: "Platform",
      description: "Build and deploy work",
    });
    await expect(infraDivider).toHaveText(/^Platform/i, { timeout: UI_TIMEOUT });

    const opsId = (
      await client.taskLabel.create.mutate({ projectId, name: "Ops", description: "On call" })
    ).id;
    await client.task.setLabel.mutate({ projectId, taskId: ids.loose, labelId: opsId });
    await expect(page.getByTestId(`sidebar-label-divider-${opsId}`)).toHaveText(/^Ops/i, {
      timeout: UI_TIMEOUT,
    });
    expect(await rowsIn(page, `sidebar-label-group-${opsId}`)).toEqual([ids.loose]);

    await client.taskLabel.delete.mutate({ projectId, id: opsId });
    await expect(page.getByTestId(`sidebar-label-divider-${opsId}`)).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect
      .poll(async () => rowsIn(page, `sidebar-unlabeled-group-${projectId}`), {
        timeout: UI_TIMEOUT,
      })
      .toContain(ids.loose);
  });

  test("mobile setup headings wrap titles and labels without clipping", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const title =
      "Keep session export redaction for secrets across runtime restarts and reconnects";
    const labelName = "Mobile layout and reference editing fixes";
    const label = await client.taskLabel.create.mutate({
      projectId,
      name: labelName,
      description: "Mobile layout",
    });
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `mobile-heading-${uniqueSuffix()}`,
      title,
      content: "Mobile heading fixture",
      relatedTaskId: ids.parent,
      deliverable: "answer",
    });
    await client.task.setLabel.mutate({ projectId, taskId: task.id, labelId: label.id });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${task.id}`);
    const field = page.getByTestId("task-setup-title");
    const trigger = page.getByTestId("task-label-select");
    await expect(field).toHaveValue(title, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`related-task-chain-${task.id}`)).toBeVisible();
    for (const width of [390, 320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(() => field.evaluate((el) => el.scrollHeight <= el.clientHeight + 1))
        .toBe(true);
      if (width < 640)
        await expect
          .poll(() =>
            trigger.evaluate((el) => {
              const label = el.querySelector("span");
              const bounds = el.getBoundingClientRect();
              return (
                bounds.left >= 0 &&
                bounds.right <= innerWidth &&
                !!label &&
                label.scrollWidth <= label.clientWidth + 1
              );
            }),
          )
          .toBe(true);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      if (width < 640) {
        const titleBox = await field.boundingBox();
        const labelBox = await trigger.boundingBox();
        expect(titleBox).not.toBeNull();
        expect(labelBox).not.toBeNull();
        // The label rides the meta strip, above the title row.
        expect((labelBox?.y ?? 0) + (labelBox?.height ?? 0)).toBeLessThanOrEqual(titleBox?.y ?? 0);
      }
    }
    await page.setViewportSize({ width: 320, height: 900 });
    await field.fill(`${title}\nwith uploads`);
    await field.press("Enter");
    const savedTitle = `${title} with uploads`;
    await expect
      .poll(async () => (await client.task.entity.query({ projectId, id: task.id }))?.title)
      .toBe(savedTitle);
    await page.reload();
    await expect(field).toHaveValue(savedTitle, { timeout: UI_TIMEOUT });
    await expect
      .poll(() => field.evaluate((el) => el.scrollHeight <= el.clientHeight + 1))
      .toBe(true);
    await trigger.click();
    await expect(page.getByTestId(`task-label-option-${label.id}`)).toBeVisible();
    await page.keyboard.press("Escape");

    const brief = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Brief-only mobile heading",
      relatedTaskId: ids.parent,
      deliverable: "answer",
    });
    await client.task.setLabel.mutate({ projectId, taskId: brief.id, labelId: label.id });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${brief.id}`);
    await expect(page.getByRole("textbox", { name: "Brief", exact: true })).toBeVisible();
    await expect(field).toHaveCount(0);
    await expect(trigger).toHaveText(labelName);
    await expect
      .poll(() => trigger.locator("span").evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
      .toBe(true);
    await expect(trigger).toBeInViewport();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
  });

  for (const timing of ["after flush", "before flush", "before flush without fallback"]) {
    test(`warm inactive workflow reply cannot move a draft to an archived workflow: ${timing}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 2200 });
      const gate = timing === "after flush" ? null : await installSignalGate(page);
      const target = await createProjectWithCoordinator("move-workflow", false);
      const id = target.projectId;
      const noFallback = timing === "before flush without fallback";
      const fallback = noFallback
        ? null
        : await client.workflow.create.mutate({
            projectId: id,
            name: "Fallback",
            coordinatorRoleId: target.coordinatorRoleId,
          });
      if (!noFallback && !fallback) throw new Error("Missing fallback workflow");
      const brief = "Move after archive " + uniqueSuffix();
      const draft = await client.task.createQuick.mutate({
        projectId,
        workflowId,
        brief,
        requirePlanApproval: false,
        deliverable: "answer",
      });
      await openPane(page);
      const workflows = (url: string) =>
        url.includes("workflow.list") && decodeURIComponent(url).includes(id);
      const warm = page.waitForResponse((r) => workflows(r.url()));
      await openQuickCreate(page, id);
      expect((await warm).ok()).toBe(true);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Create & open" })).toBeHidden();

      const first = Promise.withResolvers<undefined>();
      const second = Promise.withResolvers<undefined>();
      const releaseFirst = Promise.withResolvers<undefined>();
      const releaseSecond = Promise.withResolvers<undefined>();
      const writes: string[] = [];
      let reads = 0;
      await page.route("**/api/trpc/**", async (route) => {
        const url = route.request().url();
        if (url.includes("task.createQuick")) writes.push("create");
        if (url.includes("task.updateStatus")) writes.push("abandon");
        if (!workflows(url)) return route.continue();
        const index = ++reads;
        const response = await route.fetch();
        const body = await response.text();
        if (fallback) expect(body).toContain(fallback.id);
        if (index === 1) {
          expect(body).toContain(target.workflowId);
          first.resolve(undefined);
          await releaseFirst.promise;
        } else {
          expect(body).not.toContain(target.workflowId);
          second.resolve(undefined);
          await releaseSecond.promise;
        }
        await route.fulfill({ response });
      });
      try {
        await dragRowToProject(page, draft.id, id);
        await first.promise;
        await gate?.hold(id);
        await client.workflow.delete.mutate({ projectId: id, id: target.workflowId });
        if (gate) await gate.received("workflowChanged");
        else {
          // Flush the earlier workflow signal without changing the destination project.
          const flush = page.waitForRequest((r) => r.url().includes("project.list"));
          await publishUserSignal(page, { kind: "projectChanged", projectId });
          await flush;
        }
        releaseFirst.resolve(undefined);
        await second.promise;
        expect(writes).toEqual([]);
        expect((await client.task.get.query({ projectId, id: draft.id }))?.state.phase).toBe(
          "setup",
        );
      } finally {
        releaseFirst.resolve(undefined);
        releaseSecond.resolve(undefined);
      }
      if (noFallback) {
        await expect(page.getByText(/has no workflow/).first()).toBeVisible();
        expect(writes).toEqual([]);
        expect((await client.task.get.query({ projectId, id: draft.id }))?.state.phase).toBe(
          "setup",
        );
        await gate?.release();
        return;
      }
      await expect
        .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.state)
        .toMatchObject({ phase: "closed", outcome: "abandoned" });
      expect(writes).toEqual(["create", "abandon"]);
      const copies = (await client.task.list.query({ projectId: id })).filter(
        (row) => row.briefExcerpt === brief,
      );
      expect(copies).toHaveLength(1);
      expect(
        await client.task.get.query({ projectId: id, id: copies[0]?.id ?? "missing" }),
      ).toMatchObject({ workflowId: fallback?.id, deliveryCode: "not_required", kind: "regular" });
      await gate?.release();
    });
  }

  for (const { attach, beforeFlush } of [
    { attach: true, beforeFlush: false },
    { attach: false, beforeFlush: false },
    { attach: true, beforeFlush: true },
  ]) {
    test(`warm Code move waits for ${attach ? "first attachment" : "last removal"} before any write: ${beforeFlush ? "before" : "after"} flush`, async ({
      page,
    }) => {
      // Keep both drag endpoints in view when the target popover takes focus.
      await page.setViewportSize({ width: 1440, height: 3000 });
      const gate = beforeFlush ? await installSignalGate(page) : null;
      const target = await createProjectWithCoordinator("move", false);
      const id = target.projectId;
      const fallback = await client.workflow.create.mutate({
        projectId: id,
        name: "Still-available",
        coordinatorRoleId: target.coordinatorRoleId,
      });
      if (!fallback) throw new Error("Missing fallback workflow");
      const repo = { projectId: id, repoUrl: "https://github.com/move/demo", forgeRepoId: "1" };
      const pin = await client.task.createQuick.mutate({
        projectId: id,
        workflowId: fallback.id,
        brief: "History",
        deliverable: "answer",
        requirePlanApproval: false,
      });
      const { remoteId } = await client.e2e.historicalBranchFixture.mutate({
        kind: "pin",
        ...repo,
        taskId: pin.id,
        gitProvider: "github",
      });
      if (!remoteId) throw new Error("Missing attached remote");
      const retire = () =>
        client.e2e.historicalBranchFixture.mutate({ kind: "retire", projectId: id, remoteId });
      if (attach) await retire();
      const initial = await client.project.get.query({ id });
      if (attach) expect(initial.repoUrl).toBeNull();
      else expect(initial.connection?.ready).toBe(true);
      const brief = "Warm move " + uniqueSuffix();
      const draft = await client.task.createQuick.mutate({
        projectId,
        workflowId,
        brief,
        requirePlanApproval: false,
        deliverable: "code",
      });
      const metadata = (url: string) => {
        const request = new URL(url);
        return (
          request.pathname.split("/").at(-1)?.split(",").includes("project.get") === true &&
          decodeURIComponent(request.search).includes(id)
        );
      };
      // The sidebar's task warm-up can read the target project before the form opens.
      const warm = page.waitForResponse((r) => metadata(r.url()));
      await openPane(page);
      await openQuickCreate(page, id);
      expect((await warm).ok()).toBe(true);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Create & open" })).toBeHidden();
      const first = Promise.withResolvers<undefined>();
      const second = Promise.withResolvers<undefined>();
      const releaseFirst = Promise.withResolvers<undefined>();
      const releaseSecond = Promise.withResolvers<undefined>();
      const writes: string[] = [];
      let reads = 0;
      await page.route("**/api/trpc/**", async (route) => {
        const url = route.request().url();
        if (url.includes("task.createQuick")) writes.push("create");
        if (url.includes("task.updateStatus")) writes.push("abandon");
        if (!metadata(url)) return route.continue();
        const index = ++reads;
        const response = await route.fetch();
        if (index === 1) {
          first.resolve(undefined);
          await releaseFirst.promise;
        } else {
          second.resolve(undefined);
          await releaseSecond.promise;
        }
        await route.fulfill({ response });
      });
      try {
        await dragRowToProject(page, draft.id, id);
        await first.promise;
        // The workflow answer is already in hand while project.get is held.
        // Isolate the default change before flush; after flush also retire
        // the workflow to exercise both halves changing together.
        if (gate) await gate.hold(id);
        else await client.workflow.delete.mutate({ projectId: id, id: target.workflowId });
        const flush = gate
          ? gate.received("projectChanged")
          : page.waitForRequest((r) => r.url().includes("project.list"));
        if (attach)
          await client.e2e.historicalBranchFixture.mutate({ kind: "sibling-default", ...repo });
        else await retire();
        await flush;
        expect(writes).toEqual([]);
        releaseFirst.resolve(undefined);
        await second.promise;
        const current = await client.project.get.query({ id });
        if (attach) expect(current.connection?.ready).toBe(true);
        else expect(current.repoUrl).toBeNull();
        expect(writes).toEqual([]);
        expect((await client.task.get.query({ projectId, id: draft.id }))?.state.phase).toBe(
          "setup",
        );
      } finally {
        releaseFirst.resolve(undefined);
        releaseSecond.resolve(undefined);
      }
      await expect
        .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.state)
        .toMatchObject({ phase: "closed", outcome: "abandoned" });
      expect(writes).toEqual(["create", "abandon"]);
      const copies = (await client.task.list.query({ projectId: id })).filter(
        (row) => row.briefExcerpt === brief,
      );
      expect(copies).toHaveLength(1);
      const copy = await client.task.get.query({ projectId: id, id: copies[0]?.id ?? "missing" });
      expect(copy?.deliveryCode).toBe(attach ? "required" : "not_required");
      expect(copy?.workflowId).toBe(beforeFlush ? target.workflowId : fallback.id);
      await gate?.release();
    });
  }
});
