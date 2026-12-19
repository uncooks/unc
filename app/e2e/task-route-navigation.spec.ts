import {
  expect,
  test,
  type Browser,
  type APIRequestContext,
  type Page,
  type Request,
  type Route,
} from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { holdCacheNetwork } from "./helpers/cache-first";
import { readTaskSliceRows } from "./helpers/client-db";
import { isJsonObject, jsonValueSchema } from "../src/lib/json-value";

/**
 * Task switches on the task page are a client-side state change: the sidebar
 * link calls `history.pushState`, the route resolves from the client cache and
 * no RSC payload is requested. Only a task the cache does not hold waits,
 * behind the task skeleton.
 */

declare global {
  interface Window {
    __loadingSeen: string[];
    next: { router: { refresh(): void; push(href: string): void } };
  }
}

const LOADING_SELECTOR = [
  '[data-testid="app-loading-mark"]',
  '[data-testid="task-route-resolving"]',
  '[data-testid="task-chat-loading"]',
].join(", ");

async function seedTasks(browser: Browser, request: APIRequestContext, origin: string) {
  const unique = `${String(Date.now())}${crypto.randomUUID().slice(0, 6)}`;
  const user = await seedAuthUserAndOrg(request, {
    email: `pw-task-route-${unique}@example.com`,
    password: "password12345",
    handle: `taskroute-${unique}`,
    organizationHandle: `task-route-${unique}`,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await loginViaApi(page, user);
  const cookies = await context.cookies();
  const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const projectSlug = `task-route-${unique}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: user.organizationId,
    slug: projectSlug,
  });
  if (!project) throw new Error("project missing");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Task route fixture",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("role missing");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Default",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("workflow missing");
  const tasks = [];
  for (const name of ["alpha", "bravo", "charlie"]) {
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `${name}-${unique}`,
      title: `Route ${name}`,
      content: `Task route body ${name} ${unique}`,
      deliverable: "answer",
      requirePlanApproval: false,
    });
    tasks.push({
      id: task.id,
      projectId: project.id,
      number: task.number,
      content: `Task route body ${name} ${unique}`,
      path: `/${user.organizationHandle}/${projectSlug}/${String(task.number)}`,
    });
  }
  await context.close();
  return { user, projectSlug, tasks };
}

type Fixture = Awaited<ReturnType<typeof seedTasks>>;
type FixtureTask = Fixture["tasks"][number];

/** Records every mounted loading element from the first document on. */
async function watchLoadingElements(page: Page) {
  await page.addInitScript((selector) => {
    const seen: string[] = [];
    window.__loadingSeen = seen;
    const record = (node: Node) => {
      if (!(node instanceof Element)) return;
      const hits = node.matches(selector) ? [node] : [...node.querySelectorAll(selector)];
      for (const hit of hits) seen.push(hit.getAttribute("data-testid") ?? "?");
    };
    new MutationObserver((mutations) => {
      for (const mutation of mutations) mutation.addedNodes.forEach(record);
    }).observe(document, { childList: true, subtree: true });
  }, LOADING_SELECTOR);
  return {
    seen: () => page.evaluate(() => window.__loadingSeen),
    reset: () =>
      page.evaluate(() => {
        window.__loadingSeen.length = 0;
      }),
  };
}

/** RSC navigation requests (prefetches excluded: they render nothing). */
function watchRscRequests(page: Page) {
  const urls: string[] = [];
  page.on("request", (req) => {
    const headers = req.headers();
    if (headers["next-router-prefetch"]) return;
    if (headers.rsc === "1" || req.url().includes("_rsc=")) urls.push(req.url());
  });
  return urls;
}

const main = (page: Page) => page.getByRole("main");

async function expectTask(page: Page, task: FixtureTask) {
  await expect(page).toHaveURL(new RegExp(`${task.path}$`));
  await expect(main(page).getByText(task.content)).toBeVisible();
  await expect(page.getByTestId(`sidebar-task-link-${task.id}`)).toHaveClass(/task-sel/);
}

async function clickTask(page: Page, task: FixtureTask) {
  await page.getByTestId(`sidebar-task-link-${task.id}`).click();
  await expectTask(page, task);
}

/**
 * Calls `router.refresh()` on `task`'s page and resolves once every RSC
 * request it sent has finished or failed. The refresh requests the task and
 * the project segment, and one of them is aborted: that abort leaves the
 * `null` BFCache entry.
 */
async function refreshRouter(page: Page, task: FixtureTask) {
  const open = new Set<Request>();
  let sawTask = false;
  const { promise: settled, resolve: settle } = Promise.withResolvers<true>();
  const onStart = (req: Request) => {
    const headers = req.headers();
    if (headers.rsc !== "1" || headers["next-router-prefetch"]) return;
    open.add(req);
    if (req.url().includes(`${task.path}?_rsc=`)) sawTask = true;
  };
  const onEnd = (req: Request) => {
    if (open.delete(req) && open.size === 0 && sawTask) settle(true);
  };
  page.on("request", onStart);
  page.on("requestfinished", onEnd);
  page.on("requestfailed", onEnd);
  try {
    await page.evaluate(() => {
      window.next.router.refresh();
    });
    await settled;
  } finally {
    page.off("request", onStart);
    page.off("requestfinished", onEnd);
    page.off("requestfailed", onEnd);
  }
}

/**
 * Switches alpha -> bravo -> charlie in place, then refreshes the router.
 * The refresh runs while Next's tree still names alpha, so Next's own restore
 * of an in-place entry suspends on that segment's `null` BFCache entry.
 */
async function switchInPlaceThenRefresh(page: Page, tasks: FixtureTask[]) {
  const [alpha, bravo, charlie] = tasks;
  if (!alpha || !bravo || !charlie) throw new Error("fixture tasks missing");
  await page.goto(alpha.path);
  await expectTask(page, alpha);
  await clickTask(page, bravo);
  await clickTask(page, charlie);
  await refreshRouter(page, charlie);
  await expectTask(page, charlie);
  return { alpha, bravo, charlie };
}

test.describe("Task route navigation", () => {
  test.describe.configure({ timeout: 90_000 });
  let fixture: Fixture;
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
  });

  test("switching warm tasks requests no RSC payload and mounts no loading screen", async ({
    page,
  }) => {
    const [alpha, bravo, charlie] = fixture.tasks;
    if (!alpha || !bravo || !charlie) throw new Error("fixture tasks missing");
    const loading = await watchLoadingElements(page);
    await loginViaApi(page, fixture.user);
    await page.goto(alpha.path);
    await expectTask(page, alpha);
    const rsc = watchRscRequests(page);

    // First visits: the route resolves from the cached task list, so neither
    // the brand mark nor the route skeleton mounts. The chat's own snapshot
    // wait is allowed here.
    await loading.reset();
    await clickTask(page, bravo);
    await clickTask(page, charlie);
    expect((await loading.seen()).filter((id) => id !== "task-chat-loading")).toEqual([]);

    // Warm switches: nothing waits at all.
    await loading.reset();
    await clickTask(page, alpha);
    await clickTask(page, bravo);
    await clickTask(page, charlie);
    await clickTask(page, alpha);
    expect(await loading.seen()).toEqual([]);

    // Back and forward restore the same router tree: still no RSC request,
    // and the sidebar selection follows the URL.
    await page.goBack();
    await expectTask(page, charlie);
    await page.goBack();
    await expectTask(page, bravo);
    await page.goForward();
    await expectTask(page, charlie);
    expect(await loading.seen()).toEqual([]);
    expect(rsc).toEqual([]);
  });

  test("the server render paints the shell skeleton around the page wait", async ({ page }) => {
    const [alpha] = fixture.tasks;
    if (!alpha) throw new Error("fixture task missing");
    await loginViaApi(page, fixture.user);
    // The HTML the browser paints before any script runs: the client cache
    // gate's fallback inside the real sidebar row.
    const taskHtml = await (await page.request.get(alpha.path)).text();
    expect(taskHtml).toContain('data-slot="sidebar-wrapper"');
    expect(taskHtml).toMatch(/data-side="left"[^>]*data-slot="sidebar"/);
    expect(taskHtml).toContain('data-testid="client-cache-loading"');
    expect(taskHtml).toContain('data-variant="chat"');
    expect(taskHtml).toContain("rside-body");

    const projectPath = alpha.path.slice(0, alpha.path.lastIndexOf("/"));
    const projectHtml = await (await page.request.get(projectPath)).text();
    expect(projectHtml).toContain('data-slot="sidebar-wrapper"');
    expect(projectHtml).toContain('data-testid="client-cache-loading"');
    expect(projectHtml).toContain('data-testid="app-loading-mark"');
    expect(projectHtml).not.toContain("rside-body");
  });

  test("a task the cache does not hold shows the task skeleton, then the task", async ({
    page,
  }) => {
    const [alpha] = fixture.tasks;
    if (!alpha) throw new Error("fixture task missing");
    await loginViaApi(page, fixture.user);
    const hold = await holdCacheNetwork(page);
    try {
      await page.goto(alpha.path, { waitUntil: "domcontentloaded" });
      await hold.started;
      await expect(page.getByTestId("task-route-resolving")).toBeVisible();
      await expect(page.getByTestId("app-loading-mark")).toHaveCount(0);
      hold.release();
      await expect(main(page).getByText(alpha.content)).toBeVisible();
      await expect(page.getByTestId("task-route-resolving")).toHaveCount(0);
    } finally {
      await hold.dispose();
    }
  });

  test("an unknown task number ends at not-found, by load and by in-place switch", async ({
    page,
  }) => {
    const [alpha] = fixture.tasks;
    if (!alpha) throw new Error("fixture task missing");
    const unknown = `/${fixture.user.organizationHandle}/${fixture.projectSlug}/99999`;
    await loginViaApi(page, fixture.user);
    await page.goto(unknown);
    await expect(page).toHaveURL(/\/home$/, { timeout: 20_000 });
    // Paths that name no page at all go home too, whether or not the account
    // tree could take them.
    for (const junk of ["/.env.old", "/assets/wordmark.svg"]) {
      await page.goto(junk);
      await expect(page).toHaveURL(/\/home$/, { timeout: 20_000 });
    }
    // A zero-padded number still names a task, on a full load too.
    const padded = alpha.path.replace(/\/(\d+)$/, "/0$1");
    expect(padded).not.toBe(alpha.path);
    await page.goto(padded);
    await expect(page).toHaveURL(new RegExp(`${padded}$`));
    await expect(main(page).getByText(alpha.content)).toBeVisible();

    await page.goto(alpha.path);
    await expectTask(page, alpha);
    await page.evaluate((href) => {
      window.history.pushState(null, "", href);
    }, unknown);
    await expect(page).toHaveURL(/\/home$/, { timeout: 20_000 });
  });

  test("back and forward after a refresh keep rendering tasks without a request", async ({
    page,
  }) => {
    const loading = await watchLoadingElements(page);
    await loginViaApi(page, fixture.user);
    const { alpha, bravo } = await switchInPlaceThenRefresh(page, fixture.tasks);
    const rsc = watchRscRequests(page);
    await loading.reset();

    await page.goBack();
    await expectTask(page, bravo);
    await page.goBack();
    await expectTask(page, alpha);
    await page.goForward();
    await expectTask(page, bravo);
    expect(await loading.seen()).toEqual([]);
    expect(rsc).toEqual([]);
  });

  test("back from a non-task page onto an in-place task entry renders the task", async ({
    page,
  }) => {
    await loginViaApi(page, fixture.user);
    const { bravo } = await switchInPlaceThenRefresh(page, fixture.tasks);
    const projectPath = `/${fixture.user.organizationHandle}/${fixture.projectSlug}`;
    await page.evaluate((href) => {
      window.next.router.push(href);
    }, projectPath);
    await expect(page).toHaveURL(new RegExp(`${projectPath}$`));
    await expect(main(page).getByText(bravo.content)).toHaveCount(0);

    await page.evaluate(() => {
      window.history.go(-2);
    });
    await expectTask(page, bravo);
    await expect(page.getByTestId("app-loading-mark")).toHaveCount(0);
  });
});

/** Disable idle warmup so the destination has an entity but no detail data. */
async function disableWarmup(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
  });
}

function matchingTaskQuery(route: Route, taskId: string, procedure: string) {
  if (route.request().method() !== "GET") return null;
  const url = new URL(route.request().url());
  const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
  const index = paths.indexOf(procedure);
  if (index < 0) return null;
  const batched = url.searchParams.has("batch");
  const inputs = jsonValueSchema.parse(JSON.parse(url.searchParams.get("input") ?? "null"));
  if (!isJsonObject(inputs)) return null;
  const input = batched ? inputs[String(index)] : inputs;
  if (!input || !isJsonObject(input)) return null;
  const json = input.json ?? null;
  if (!isJsonObject(json) || json.taskId !== taskId) return null;
  return { index, paths, batched };
}

/** Preserve each successful sibling's real response while failing the named operation. */
async function failTaskQuery(
  route: Route,
  match: NonNullable<ReturnType<typeof matchingTaskQuery>>,
) {
  const response = await route.fetch();
  const payload = jsonValueSchema.parse(await response.json());
  const failure = {
    error: {
      json: {
        message: "Fixture failure",
        code: -32603,
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      },
    },
  };
  if (match.batched) {
    if (!Array.isArray(payload)) throw new Error("Expected batched query response");
    payload[match.index] = failure;
  }
  await route.fulfill({
    response,
    status: match.batched ? 207 : 500,
    json: match.batched ? payload : failure,
  });
}

async function holdTaskQuery(page: Page, taskId: string, procedure: string) {
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  await page.route("**/api/trpc/**", async (route) => {
    const match = matchingTaskQuery(route, taskId, procedure);
    if (match) {
      if (match.paths.length > 1) {
        // A retryable operation error delivers successful siblings immediately.
        // Its isolated retry provides the independently controlled loading boundary.
        await failTaskQuery(route, match);
        return;
      }
      started.resolve(undefined);
      await gate.promise;
    }
    await route.continue().catch(() => undefined);
  });
  return {
    started: started.promise,
    release: () => {
      gate.resolve(undefined);
    },
  };
}

async function expectIndependentSetupSlice(page: Page, taskId: string, procedure: string) {
  if (procedure === "task.snapshot") return;
  const sibling =
    procedure === "task.projectSetupSlice" ? "task.taskMetaSlice" : "task.projectSetupSlice";
  await expect
    .poll(async () =>
      (await readTaskSliceRows(page)).filter((row) => row.taskId === taskId).map((row) => row.path),
    )
    .toContain(sibling);
  const paths = (await readTaskSliceRows(page))
    .filter((row) => row.taskId === taskId)
    .map((row) => row.path);
  expect(paths).not.toContain(procedure);
  await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
}

for (const procedure of ["task.snapshot", "task.taskMetaSlice", "task.projectSetupSlice"]) {
  test(`task row stays pending while the listed setup destination waits for ${procedure}`, async ({
    browser,
    page,
    request,
  }, info) => {
    const fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
    const [alpha, bravo] = fixture.tasks;
    if (!alpha || !bravo) throw new Error("fixture tasks missing");
    await disableWarmup(page);
    await loginViaApi(page, fixture.user);
    await page.goto(alpha.path);
    await expectTask(page, alpha);
    const held = await holdTaskQuery(page, bravo.id, procedure);
    const link = page.getByTestId(`sidebar-task-link-${bravo.id}`);
    try {
      await link.click();
      await held.started;
      await expect(page).toHaveURL(new RegExp(`${bravo.path}$`));
      await expect(link.getByLabel("Loading", { exact: true })).toBeVisible();
      if (procedure === "task.snapshot")
        await expect(page.getByTestId("task-chat-loading")).toBeVisible();
      else await expect(main(page).locator('[data-variant="setup"]')).toBeVisible();
      await expectIndependentSetupSlice(page, bravo.id, procedure);
      held.release();
      await expectTask(page, bravo);
      await expect(link.getByLabel("Loading", { exact: true })).toHaveCount(0);
    } finally {
      held.release();
    }
  });
}

test("a superseded cold destination cannot clear or strand the latest row spinner", async ({
  browser,
  page,
  request,
}, info) => {
  const fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
  const [alpha, bravo, charlie] = fixture.tasks;
  if (!alpha || !bravo || !charlie) throw new Error("fixture tasks missing");
  await disableWarmup(page);
  await loginViaApi(page, fixture.user);
  await page.goto(alpha.path);
  await expectTask(page, alpha);
  const gates = new Map(
    [bravo, charlie].map((task) => [task.id, Promise.withResolvers<undefined>()]),
  );
  await page.route("**/api/trpc/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    for (const [id, gate] of gates)
      if (url.includes("task.snapshot") && url.includes(id)) await gate.promise;
    await route.continue().catch(() => undefined);
  });
  const b = page.getByTestId(`sidebar-task-link-${bravo.id}`);
  const c = page.getByTestId(`sidebar-task-link-${charlie.id}`);
  try {
    await b.click();
    await expect(b.getByLabel("Loading", { exact: true })).toBeVisible();
    await c.click();
    await expect(c.getByLabel("Loading", { exact: true })).toBeVisible();
    await expect(b.getByLabel("Loading", { exact: true })).toHaveCount(0);
    gates.get(bravo.id)?.resolve(undefined);
    await expect(c.getByLabel("Loading", { exact: true })).toBeVisible();
    gates.get(charlie.id)?.resolve(undefined);
    await expectTask(page, charlie);
    await expect(c.getByLabel("Loading", { exact: true })).toHaveCount(0);
  } finally {
    for (const gate of gates.values()) gate.resolve(undefined);
  }
});

test("non-setup content acknowledges a held snapshot without waiting for background work", async ({
  browser,
  page,
  request,
}, info) => {
  const fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
  const [alpha, bravo] = fixture.tasks;
  if (!alpha || !bravo) throw new Error("fixture tasks missing");
  await disableWarmup(page);
  await loginViaApi(page, fixture.user);
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    info.project.use.baseURL ?? "",
    cookies.map((c) => `${c.name}=${c.value}`).join("; "),
  );
  await client.e2e.setTaskStatePreset.mutate({
    projectId: bravo.projectId,
    taskId: bravo.id,
    preset: "executing",
  });
  await page.goto(alpha.path);
  await expectTask(page, alpha);
  const held = await holdTaskQuery(page, bravo.id, "task.snapshot");
  const link = page.getByTestId(`sidebar-task-link-${bravo.id}`);
  try {
    await link.click();
    await held.started;
    await expect(page.getByTestId("task-chat-loading")).toBeVisible();
    await expect(link.getByLabel("Loading", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const slow = page.locator('[aria-live="polite"]').filter({ hasText: "Loading…" });
    await expect(slow).not.toBeVisible();
    await expect(slow).toBeVisible({ timeout: 8000 });
    held.release();
    await expect(slow).not.toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
    await expect(link.getByLabel("Loading", { exact: true })).toHaveCount(0);
    await clickTask(page, alpha);
    const network = await holdCacheNetwork(page);
    try {
      await link.click();
      await expect(page).toHaveURL(new RegExp(`${bravo.path}$`));
      await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
      await expect(link.getByLabel("Loading", { exact: true })).toHaveCount(0);
    } finally {
      await network.dispose();
    }
  } finally {
    held.release();
  }
});

for (const procedure of ["task.snapshot", "task.taskMetaSlice", "task.projectSetupSlice"]) {
  test(`initial ${procedure} failure clears pending on the destination error view`, async ({
    browser,
    page,
    request,
  }, info) => {
    const fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
    const [alpha, bravo] = fixture.tasks;
    if (!alpha || !bravo) throw new Error("fixture tasks missing");
    await disableWarmup(page);
    await loginViaApi(page, fixture.user);
    await page.goto(alpha.path);
    await expectTask(page, alpha);
    await page.route("**/api/trpc/**", async (route) => {
      const match = matchingTaskQuery(route, bravo.id, procedure);
      if (match) await failTaskQuery(route, match);
      else await route.continue();
    });
    const link = page.getByTestId(`sidebar-task-link-${bravo.id}`);
    await link.click();
    await expect(
      main(page).getByText(
        procedure === "task.snapshot"
          ? "Task details could not be loaded."
          : "Task setup could not be loaded.",
      ),
    ).toBeVisible({ timeout: 20_000 });
    await expectIndependentSetupSlice(page, bravo.id, procedure);
    await expect(link.getByLabel("Loading", { exact: true })).toHaveCount(0);
  });
}

test("leaving a delayed destination cancels its row feedback", async ({
  browser,
  page,
  request,
}, info) => {
  const fixture = await seedTasks(browser, request, info.project.use.baseURL ?? "");
  const [alpha, bravo] = fixture.tasks;
  if (!alpha || !bravo) throw new Error("fixture tasks missing");
  await disableWarmup(page);
  await loginViaApi(page, fixture.user);
  await page.goto(alpha.path);
  await expectTask(page, alpha);
  const held = await holdTaskQuery(page, bravo.id, "task.snapshot");
  const link = page.getByTestId(`sidebar-task-link-${bravo.id}`);
  try {
    await link.click();
    await held.started;
    await expect(link.getByLabel("Loading", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      window.next.router.push("/home");
    });
    await expect(page).toHaveURL(/\/home$/);
    await expect(link.getByLabel("Loading", { exact: true })).toHaveCount(0);
    held.release();
    await expect(page).toHaveURL(/\/home$/);
  } finally {
    held.release();
  }
});
