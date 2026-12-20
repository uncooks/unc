import { test, expect, type Page, type Request } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime } from "./helpers/fake-runtime";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { parseUserSignalJson } from "@/lib/user-event-wire";
import type { RuntimeUsageByAdapter } from "@/server/db/json-types";

/** The tooltip's "Checked …" text for `iso`, formatted in the page's locale and zone. */
async function checkedText(page: Page, iso: string): Promise<string> {
  const formatted = await page.evaluate(
    (at) =>
      new Date(at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    iso,
  );
  return `Checked ${formatted}`;
}

function seedUsage(hour: number, pct: number): RuntimeUsageByAdapter {
  const snapshot = {
    capturedAt: `2026-09-14T${String(hour)}:00:00Z`,
    fiveHour: { utilizationPct: pct, resetsAt: null },
    sevenDay: null,
    sevenDaySonnet: null,
  };
  return {
    claude: snapshot,
    codex: { ...snapshot, fiveHour: { utilizationPct: pct + 1, resetsAt: null } },
  };
}

test("reports update an open tooltip without HTTP, and newer seeds survive same-runtime navigation", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Missing base URL");
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `usage-${unique}@example.com`,
    password: "password12345",
    handle: `usage-${unique}`,
    organizationHandle: `usage-org-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = await page.context().cookies();
  const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `usage-${unique}`,
  });
  if (!project) throw new Error("Missing project");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "coordinator",
    description: "Task coordinator",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("Missing role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "default",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("Missing workflow");
  const taskA = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    deliverable: "answer",
    slug: "usage-a",
    title: "Usage A",
    content: "Usage A",
  });
  const taskB = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    deliverable: "answer",
    slug: "usage-b",
    title: "Usage B",
    content: "Usage B",
  });
  for (const task of [taskA, taskB]) {
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: task.id,
      preset: "executing",
    });
  }
  const runtime = await connectFakeRuntime(client, origin, {
    name: "Usage runtime",
    ackCommands: true,
  });
  // Background warm-up of A can land A's newer seed before the reports below,
  // or send a request inside the no-HTTP window. Save-Data turns it off.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", { value: { saveData: true } });
  });
  const errors = captureBackgroundErrors(page);
  const usageFrames: string[] = [];
  await page.routeWebSocket(/\/ws\/user(\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const parsed = parseUserSignalJson(String(message));
      if (parsed?.type === "runtimeUsageChanged") usageFrames.push(parsed.adapter);
      socket.send(message);
    });
  });

  // Hold task B's HTTP seed at 11:00 and A's at 13:00. The report path itself is real.
  // The seed override isolates the cached-response race from runtime scheduling.
  // The sidebar reads the runtime from `task.runtimeSlice`, whose payload has no
  // task id, so each batched entry is matched to its task through the batch input.
  const seeded = new Set(["task.snapshot", "task.runtimeSlice"]);
  await page.route("**/api/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    if (!procedures.some((procedure) => seeded.has(procedure))) return route.continue();
    const inputs = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
      string,
      { json?: { taskId?: string } } | undefined
    >;
    const response = await route.fetch();
    const body = (await response.json()) as {
      result?: { data?: { json?: { runtime?: object } } };
    }[];
    procedures.forEach((procedure, index) => {
      const taskId = inputs[String(index)]?.json?.taskId;
      const data = body[index]?.result?.data?.json;
      if (!seeded.has(procedure) || !data || (taskId !== taskA.id && taskId !== taskB.id)) return;
      data.runtime = {
        id: runtime.runtimeId,
        name: "Usage runtime",
        connected: true,
        lastUsage: taskId === taskA.id ? seedUsage(13, 61) : seedUsage(11, 21),
      };
    });
    await route.fulfill({ response, json: body });
  });
  // Next's visible project link prefetch is independent of usage delivery.
  // Its metadata request follows the route-tree request. Wait for those response
  // headers before measuring a zero-HTTP report; RSC streams can stay open.
  const projectPrefetch = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === `/${seed.organizationHandle}/${project.slug}` &&
      url.searchParams.has("_rsc") &&
      response.request().headers()["next-router-prefetch"] === "1" &&
      decodeURIComponent(response.request().headers()["next-router-state-tree"] ?? "").includes(
        '"metadata-only"',
      )
    );
  });
  try {
    await gotoResolved(page, `${origin}/api/go/task/${taskB.id}`);
    const trigger = page.getByTestId("sidebar-runtime-usage-trigger");
    await expect(trigger).toBeVisible();
    await trigger.hover();
    const tooltip = page
      .locator('[data-slot="tooltip-content"]')
      .filter({ hasText: "Claude session" });
    await expect(tooltip).toContainText("21%");
    const checkedAt = tooltip.getByTestId("runtime-usage-checked-at");
    await expect(checkedAt).toHaveText(await checkedText(page, "2026-09-14T11:00:00Z"));
    const prefetched = await projectPrefetch;
    expect(prefetched.ok()).toBe(true);
    const requests: string[] = [];
    const capture = (req: Request) => {
      if (/^https?:/.test(req.url())) requests.push(req.url());
    };
    page.on("request", capture);
    try {
      await runtime.sendSignal({
        type: "ClaudeUsageReport",
        capturedAt: "2026-09-14T12:00:00Z",
        fiveHour: { utilizationPct: 41 },
      });
      await expect(tooltip).toContainText("41%");
      await expect(checkedAt).toHaveText(await checkedText(page, "2026-09-14T12:00:00Z"));
      await runtime.sendSignal({
        type: "CodexUsageReport",
        capturedAt: "2026-09-14T12:00:00Z",
        primary: { utilizationPct: 42, windowDurationMins: 300 },
      });
      await expect(tooltip).toContainText("42%");
      await expect(tooltip).toContainText("41%");
      await page.waitForTimeout(400);
      expect(usageFrames).toEqual(["claude", "codex"]);
      expect(requests).toEqual([]);
    } finally {
      page.off("request", capture);
    }
    await page.mouse.move(0, 0);
    await expect(tooltip).not.toBeVisible();
    await page.getByTestId(`sidebar-task-link-${taskA.id}`).click();
    await expect(page.getByLabel("Task title")).toHaveValue("Usage A");
    await expect(trigger).toBeVisible();
    await expect(tooltip).not.toBeVisible();
    // No tooltip mount on A: its sidebar must still retain the newer HTTP seed.
    await page.getByTestId(`sidebar-task-link-${taskB.id}`).click();
    await expect(page.getByLabel("Task title")).toHaveValue("Usage B");
    await trigger.hover();
    await expect(tooltip).toContainText("61%");
    await expect(tooltip).toContainText("62%");
    await expect(tooltip).not.toContainText("41%");
    await expect(checkedAt).toHaveText(await checkedText(page, "2026-09-14T13:00:00Z"));
    await errors.expectNone();
  } finally {
    errors.dispose();
    await runtime.close();
  }
});
