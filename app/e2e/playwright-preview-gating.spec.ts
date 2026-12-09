import { sealForAccount } from "./helpers/sealed-secrets";
import { gotoResolved } from "./helpers/nav";
/** Preview button gating and dialog lease recovery in the browser. */
import { test, expect, type WebSocketRoute } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

test.describe("playwright preview button gating", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let cookieHeader = "";
  let fakeRuntime: FakeRuntime | undefined;

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-preview-gate-${unique}@example.com`,
      password: "password12345",
      handle: `pwpvgate${unique.slice(0, 8)}`,
      organizationHandle: `preview-gate-org-${unique}`,
    });
  });

  test.afterAll(async () => {
    await fakeRuntime?.close();
  });

  test("setup: create project, task, and a running agent", async ({ page }) => {
    const origin = projectBaseURL();

    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `preview-gate-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!projectResult) throw new Error("Failed to create project");
    projectId = projectResult.id;

    const coordinatorRole = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorRole) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinatorRole.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `task-preview-gate-${unique.slice(0, 12)}`,
      title: "Test task for playwright preview gating",
      content: "Test task content",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: taskResult.id,
      preset: "executing",
    });
    taskId = taskResult.id;
    // The preview tests put the agent's process on this runtime.
    fakeRuntime = await connectFakeRuntime(client, origin, { ackCommands: true });
  });

  test("playwright preview button is absent when agent has no playwright sessions", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    // The MonitorPlay button must NOT be present — playwrightSessions is empty/null
    // on a freshly created agent.
    const pwBtn = page.getByRole("button", { name: "Open Playwright browser preview" });
    await expect(pwBtn).not.toBeVisible({ timeout: 5_000 });
  });

  test("playwright preview button is absent even after page reload (sessions still empty)", async ({
    page,
  }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");
    await page.reload();
    await page.waitForLoadState("networkidle");

    const pwBtn = page.getByRole("button", { name: "Open Playwright browser preview" });
    await expect(pwBtn).not.toBeVisible({ timeout: 5_000 });
  });

  for (const service of ["dev-server", "playwright"] as const) {
    test(`${service} dialog retains its idle lease and recovers an expired session`, async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const client = createTrpcClient(origin, cookieHeader);
      await client.e2e.injectWorktreeChanged.mutate({
        projectId,
        taskId,
        changedFiles: [
          { path: "preview-fixture.ts", kind: "modified", additions: 1, deletions: 1 },
        ],
      });
      if (!fakeRuntime) throw new Error("The setup test connects the fake runtime");
      const preview = await client.e2e.setAgentPreviewState.mutate({
        projectId,
        taskId,
        runtimeId: fakeRuntime.runtimeId,
      });
      expect(preview.agentIds.length).toBeGreaterThan(0);
      let creates = 0;
      const closed: string[] = [];
      const channels: WebSocketRoute[] = [];
      await page.route(/\/api\/trpc\/.*preview\.(createSession|closeSession)/, async (route) => {
        const methods = new URL(route.request().url()).pathname.split("/").at(-1)?.split(",") ?? [];
        const input = JSON.parse(route.request().postData() ?? "{}") as Record<
          string,
          { json?: { sessionId?: string } }
        >;
        const results = methods.map((method, i) => {
          if (method === "preview.createSession") {
            creates++;
            return {
              result: {
                data: {
                  json: {
                    sessionId: `viewer-${creates}`,
                    url: `${origin}/preview-fixture/${service}/${creates}`,
                  },
                },
              },
            };
          }
          if (method !== "preview.closeSession")
            throw new Error(`Unexpected preview batch: ${method}`);
          const id = input[String(i)]?.json?.sessionId;
          if (id) closed.push(id);
          return { result: { data: { json: { ok: true } } } };
        });
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(results) });
      });
      await page.route("**/preview-fixture/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Preview</title><p>Idle preview</p>",
        }),
      );
      await page.routeWebSocket(/\/ws\/preview-viewer\?/, (ws) => {
        channels.push(ws);
        ws.send(JSON.stringify({ type: "previewViewerRenewed" }));
      });
      await page.clock.install();
      await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
      const label =
        service === "playwright" ? "Open Playwright browser preview" : "Open dev server preview";
      await page.getByRole("button", { name: label, exact: true }).first().click();
      const frame = page.locator(`iframe[src*="/preview-fixture/${service}/"]`);
      await expect(frame).toHaveAttribute("src", `${origin}/preview-fixture/${service}/1`);
      await expect.poll(() => channels.length).toBe(1);
      for (let i = 0; i < 5; i++) {
        await page.clock.runFor(30_000);
        channels[0]?.send(JSON.stringify({ type: "previewViewerRenewed" }));
      }
      expect(creates).toBe(1);
      expect(closed).toEqual([]);
      await channels[0]?.close({ code: 1012, reason: "replica restart" });
      await page.clock.runFor(2100);
      await expect.poll(() => channels.length).toBe(2);
      expect(new URL(channels[1]?.url() ?? "").searchParams.get("sessionId")).toBe("viewer-1");
      expect(creates).toBe(1);
      await channels[1]?.close({ code: 4004, reason: "viewer lease expired" });
      await expect.poll(() => creates).toBe(2);
      await expect(frame).toHaveAttribute("src", `${origin}/preview-fixture/${service}/2`);
      await expect.poll(() => channels.length).toBe(3);
      await page.getByRole("button", { name: "Close preview", exact: true }).first().click();
      await expect.poll(() => closed.includes("viewer-2")).toBe(true);
      await page.clock.runFor(10_000);
      expect(creates).toBe(2);
      expect(channels).toHaveLength(3);
    });
  }
});
