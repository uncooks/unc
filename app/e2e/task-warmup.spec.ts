import { sealForAccount } from "./helpers/sealed-secrets";
import { expect, test, type Page } from "@playwright/test";
import { seedCacheFixture, holdCacheNetwork, waitForCheckpointedTask } from "./helpers/cache-first";
import { gotoResolved } from "./helpers/nav";
import { readClientCacheStore, readTaskEventRows } from "./helpers/client-db";
import { openAccountSettings } from "./helpers/sidebar";
import { taskPageDetailPaths } from "../src/lib/task-page-slices";

type Fixture = Awaited<ReturnType<typeof seedCacheFixture>>;

const rightSidebar = (page: Page) =>
  page
    .locator('[data-slot="sidebar"]')
    .filter({ has: page.locator(".rside-body") })
    .last();

/** A second open task in the fixture's project, with its own transcript and todo. */
async function seedSiblingTask(
  fixture: Fixture,
  name: string,
  preset: "executing" | "closed_success",
  options: { projectId?: string; roleId?: string; deliverable?: "answer" | "code" } = {},
) {
  const unique = `${name}-${crypto.randomUUID().slice(0, 8)}`;
  const { client } = fixture;
  const project = { id: options.projectId ?? fixture.project.id };
  const task = await client.task.create.mutate({
    projectId: project.id,
    slug: `warm-${unique}`,
    title: `Warm ${unique}`,
    content: "Warm-up fixture",
    deliverable: options.deliverable ?? "answer",
    requirePlanApproval: false,
  });
  await client.e2e.setTaskStatePreset.mutate({ projectId: project.id, taskId: task.id, preset });
  const coordinator = await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: options.roleId ?? fixture.role.id,
    wireName: "coordinator",
    state: "idle",
  });
  const todoText = `Warm todo ${unique}`;
  const prose = `Warm prose ${unique}`;
  await client.e2e.injectTodo.mutate({
    projectId: project.id,
    taskId: task.id,
    kind: "assignment",
    content: todoText,
    createdByAgentId: coordinator.agentId,
    targetType: "agent",
    targetAgentId: coordinator.agentId,
  });
  await client.e2e.seedLargeTranscript.mutate({
    projectId: project.id,
    taskId: task.id,
    agentId: coordinator.agentId,
    count: 6,
    pendingText: prose,
  });
  return { task, todoText, prose };
}

async function slicePaths(page: Page, taskId: string): Promise<string[]> {
  const rows = await readClientCacheStore<{ taskId: string; path: string }>(page, "taskSlices");
  return rows
    .filter((row) => row.taskId === taskId)
    .map((row) => row.path)
    .sort();
}

async function eventCount(page: Page, taskId: string): Promise<number> {
  return (await readTaskEventRows(page)).filter((row) => row.taskId === taskId).length;
}

async function journalMode(page: Page, taskId: string): Promise<string | undefined> {
  const rows = await readClientCacheStore<{ taskId: string; verbosity?: string }>(page, "taskMeta");
  return rows.find((row) => row.taskId === taskId)?.verbosity;
}

/** Waits until B's page slices, transcript journal, route answer and task
 *  entity are in IndexedDB. */
async function waitForWarmTask(page: Page, taskId: string) {
  const required = taskPageDetailPaths(false).sort();
  await expect
    .poll(() => slicePaths(page, taskId), { timeout: 30_000 })
    .toEqual(expect.arrayContaining(required));
  await expect.poll(() => eventCount(page, taskId), { timeout: 30_000 }).toBeGreaterThan(0);
  // The route answer the right sidebar resolves the task id from.
  await expect
    .poll(
      async () =>
        (await readClientCacheStore<{ key: string; value: string }>(page, "kv")).some(
          (row) => row.key.includes('"resolveRoute"') && row.value.includes(taskId),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  await waitForCheckpointedTask(page, taskId);
}

test.describe("Background task warm-up", () => {
  test.setTimeout(120_000);

  test("an open task never visited paints from cache after warm-up, on navigation and on reload", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const a = await seedCacheFixture(page, request, baseURL);
    const b = await seedSiblingTask(a, "b", "executing");
    const c = await seedSiblingTask(a, "c", "closed_success");

    // Cold cache: task.list arrives only after the first idle callback, so the
    // warm-up has to pick the list up from a later pass.
    let releaseList!: () => void;
    const listHeld = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listRoute = /\/api\/trpc\/(?:[^?]*,)?task\.list(?:,|\?)/;
    // Unrouting while a held continue is in flight can fail that continue,
    // leaving the request unsent, so the release waits for every continue.
    const continued: Promise<void>[] = [];
    await page.route(listRoute, (route) => {
      const done = listHeld.then(() => route.continue());
      continued.push(done);
      return done;
    });
    await gotoResolved(page, `${baseURL}/api/go/task/${a.task.id}`);
    // A's transcript waits on the list too; the shell is enough here.
    await page.waitForLoadState("load");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestIdleCallback(
            () => {
              resolve();
            },
            { timeout: 5_000 },
          );
        }),
    );
    releaseList();
    await Promise.all(continued);
    await page.unroute(listRoute);
    await expect(page.getByText(a.prose).first()).toBeVisible();

    await waitForWarmTask(page, b.task.id);
    expect(await slicePaths(page, c.task.id)).toEqual([]);

    const hold = await holdCacheNetwork(page);
    try {
      // Client-side navigation through the sidebar.
      await page.getByTestId(`sidebar-task-link-${b.task.id}`).click();
      await expect(page.getByText(b.prose).first()).toBeVisible();
      await expect(rightSidebar(page).getByText(b.todoText).first()).toBeVisible();

      // Reload, still held.
      await page.reload({ waitUntil: "domcontentloaded" });
      await hold.started;
      await expect(page.getByText(b.prose).first()).toBeVisible();
      await expect(rightSidebar(page).getByText(b.todoText).first()).toBeVisible();
    } finally {
      await hold.dispose();
    }
  });

  test("a code task in another project paints its Git controls from cache after warm-up", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const a = await seedCacheFixture(page, request, baseURL);
    // A second project with a repository. A's page caches only A's project
    // row, so B's Git controls depend on the warm-up caching B's.
    const other = await a.client.project.createForAccount.mutate({
      accountId: a.seed.organizationId,
      slug: `warm-git-${crypto.randomUUID().slice(0, 8)}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(a.client, a.seed.organizationId, "test-placeholder-token"),
    });
    if (!other) throw new Error("project missing");
    const role = await a.client.role.create.mutate({
      projectId: other.id,
      name: "Warm-Coordinator",
      description: "Warm-up test coordinator",
      systemPrompt: "Receive input",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role missing");
    const b = await seedSiblingTask(a, "git", "executing", {
      projectId: other.id,
      roleId: role.id,
      deliverable: "code",
    });
    await gotoResolved(page, `${baseURL}/api/go/task/${a.task.id}`);
    await expect(page.getByText(a.prose).first()).toBeVisible();
    await waitForWarmTask(page, b.task.id);
    await expect
      .poll(
        async () =>
          (await readClientCacheStore<{ key: string; value: string }>(page, "kv")).some(
            (row) =>
              row.key.includes('"project"') &&
              row.key.includes('"get"') &&
              row.key.includes(other.id),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);

    const hold = await holdCacheNetwork(page);
    try {
      await page.getByTestId(`sidebar-task-link-${b.task.id}`).click();
      await expect(page.getByText(b.prose).first()).toBeVisible();
      await expect(rightSidebar(page).getByTestId("task-setting-dev-server")).toBeVisible();
    } finally {
      await hold.dispose();
    }
  });

  test("a verbosity toggle re-warms journals in the new mode", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const a = await seedCacheFixture(page, request, baseURL);
    const b = await seedSiblingTask(a, "b", "executing");
    await gotoResolved(page, `${baseURL}/api/go/task/${a.task.id}`);
    await expect(page.getByText(a.prose).first()).toBeVisible();
    await waitForWarmTask(page, b.task.id);
    const before = await journalMode(page, b.task.id);
    const after = before === "verbose" ? "concise" : "verbose";

    await openAccountSettings(page, "preferences");
    await page.getByTestId("prefs-verbose-switch").click();
    await page.keyboard.press("Escape");
    await expect.poll(() => journalMode(page, b.task.id), { timeout: 30_000 }).toBe(after);
    await expect.poll(() => eventCount(page, b.task.id), { timeout: 30_000 }).toBeGreaterThan(0);

    const hold = await holdCacheNetwork(page);
    try {
      await page.getByTestId(`sidebar-task-link-${b.task.id}`).click();
      await expect(page.getByText(b.prose).first()).toBeVisible();
    } finally {
      await hold.dispose();
    }
  });
});
