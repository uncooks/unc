import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { holdCacheNetwork } from "./helpers/cache-first";
import { gotoResolved } from "./helpers/nav";
import {
  readKvRows,
  readCheckpointRows,
  readLocalStorageKeys,
  LEGACY_RQ_CACHE_LOCALSTORAGE_KEY,
} from "./helpers/client-db";

test.describe("Client cache persistence (IndexedDB)", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let taskId = "";
  const taskTitle = `Persisted task ${String(Date.now())}`;

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-cache-persist-${unique}@example.com`,
      password: "password12345",
      handle: `pwcachepersist-${unique}`,
      organizationHandle: `cache-persist-e2e-org-${unique}`,
    });
  });

  test("setup: create project + task, load the sidebar once so task.list persists", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `cache-persist-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const task = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `task-${unique}`,
      title: taskTitle,
      content: "content",
      requirePlanApproval: false,
    });
    taskId = task.id;

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toBeVisible({ timeout: 10_000 });
  });

  test("the legacy unc-rq-cache localStorage blob is never written", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toBeVisible({ timeout: 10_000 });

    const keys = await readLocalStorageKeys(page);
    expect(keys).not.toContain(LEGACY_RQ_CACHE_LOCALSTORAGE_KEY);
  });

  test("task.list memberships persist in a covered checkpoint and stay out of kv", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toBeVisible({ timeout: 10_000 });

    // The checkpoint writer debounces revisions.
    await expect
      .poll(
        async () => {
          const rows = await readCheckpointRows(page);
          return rows.some(
            (row) =>
              row.key === "entity-store" &&
              row.value.includes(taskId) &&
              row.value.includes("coveredCursor"),
          );
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(
      (await readKvRows(page)).some(
        (row) =>
          row.key.startsWith('rq-[["task","list"]') ||
          row.key.startsWith('rq-[["task","listDone"]'),
      ),
    ).toBe(false);
  });

  test("reload paints the sidebar with data restored from IndexedDB, with all RPC requests and socket frames held", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => (await readKvRows(page)).length > 0, { timeout: 10_000 })
      .toBe(true);

    await expect
      .poll(async () =>
        (await readCheckpointRows(page)).some(
          (row) => row.value.includes(taskId) && row.value.includes("coveredCursor"),
        ),
      )
      .toBe(true);
    const hold = await holdCacheNetwork(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    try {
      await expect(page.getByTestId(`sidebar-task-link-${taskId}`)).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByText(taskTitle)).toBeVisible({ timeout: 10_000 });
    } finally {
      await hold.dispose();
    }
  });
});
