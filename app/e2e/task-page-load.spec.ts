import { expect, test, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { connectFakeRuntime } from "./helpers/fake-runtime";

/**
 * A task page load sends no tRPC mutation and no request to the `/api/go/`
 * redirect routes, even with transcript rows that link through them. `/`
 * answers with one 307 to `/home` from the router.
 */

async function seedProject(page: Page, request: APIRequestContext, baseURL: string) {
  const unique = `${String(Date.now())}${crypto.randomUUID().slice(0, 8)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-page-load-${unique}@example.com`,
    password: "password12345",
    handle: `pwpageload-${unique}`,
    organizationHandle: `page-load-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    baseURL,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `page-load-${unique}`,
  });
  if (!project) throw new Error("project missing");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Page load fixture",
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
  return { unique, seed, client, project, workflow };
}

/** Loads `url` and records tRPC mutations and `/api/go/` requests until the
 *  page and its idle work (journal prune, overlay preload, warm-up) settle. */
async function loadRequests(page: Page, url: string, ready: () => Promise<void>) {
  const mutations: string[] = [];
  const goRequests: string[] = [];
  const onRequest = (req: Request) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/trpc/") && req.method() === "POST") mutations.push(path);
    if (path.startsWith("/api/go/")) goRequests.push(path);
  };
  page.on("request", onRequest);
  try {
    await page.goto(url);
    await ready();
    await page.waitForLoadState("networkidle");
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
    await page.waitForLoadState("networkidle");
  } finally {
    page.off("request", onRequest);
  }
  return { mutations, goRequests };
}

test.describe("Task page load", () => {
  test.setTimeout(90_000);

  test("fires no mutation and no /api/go request while loading a task with a plan row", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const { unique, client, project, workflow } = await seedProject(page, request, baseURL);
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `page-load-${unique}`,
      title: "Page load fixture",
      content: "Plan content",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    const scope = { projectId: project.id, taskId: task.id };
    await client.e2e.setTaskStatePreset.mutate({ ...scope, preset: "plan_authoring" });
    await client.e2e.injectPendingPlan.mutate(scope);
    // A rejection leaves a transcript row linking `/api/go/task/<id>?planId=`.
    const actions = await client.task.actions.query(scope);
    const reject = actions?.availableActions.find((action) => action.kind === "reject_plan");
    if (!reject) throw new Error("reject_plan action missing");
    await client.task.rejectPlan.mutate({
      ...scope,
      feedback: "Rework it",
      action: reject,
      commandId: crypto.randomUUID(),
    });

    await gotoResolved(page, `${baseURL}/api/go/task/${task.id}`);
    const planRow = page.getByTestId("transcript-user-act-plan-rejected");
    await expect(planRow).toBeVisible({ timeout: 20_000 });

    const seen = await loadRequests(page, page.url(), async () => {
      await expect(planRow).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('a[href^="/api/go/task/"]').first()).toBeVisible();
    });
    expect(seen.mutations).toEqual([]);
    expect(seen.goRequests).toEqual([]);
  });

  test("fires no mutation loading a setup task or an empty Manager task with a saved runtime", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const { unique, client, project, workflow } = await seedProject(page, request, baseURL);
    const runtime = await connectFakeRuntime(client, baseURL, { name: "Saved runtime" });
    try {
      await client.runtimePref.set.mutate({ projectId: project.id, runtimeId: runtime.runtimeId });
      const task = await client.task.create.mutate({
        projectId: project.id,
        workflowId: workflow.id,
        slug: `setup-${unique}`,
        title: "Setup load fixture",
        content: "Setup content",
        deliverable: "answer",
      });

      await gotoResolved(page, `${baseURL}/api/go/task/${task.id}`);
      const primary = page.getByTestId("task-setup-primary");
      await expect(primary).toBeVisible({ timeout: 20_000 });
      const setup = await loadRequests(page, page.url(), async () => {
        await expect(primary).toBeVisible({ timeout: 20_000 });
        await expect(page.getByText("Saved runtime").first()).toBeVisible();
      });
      expect(setup.mutations).toEqual([]);

      const managerTask = await client.task.createManager.mutate({
        brief: "Coordinate the project",
        projectId: project.id,
        commandId: crypto.randomUUID(),
      });
      await gotoResolved(page, `${baseURL}/api/go/task/${managerTask.taskId}`);
      await expect(primary).toBeVisible({ timeout: 20_000 });
      const manager = await loadRequests(page, page.url(), async () => {
        await expect(primary).toBeVisible({ timeout: 20_000 });
      });
      expect(manager.mutations).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  test("/ redirects to /home with one 307 and no render", async ({ request, baseURL }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const res = await request.get(`${baseURL}/`, { maxRedirects: 0 });
    expect(res.status()).toBe(307);
    expect(res.headers().location).toBe("/home");
    expect(res.headers()["content-type"] ?? "").not.toContain("text/html");
  });
});
