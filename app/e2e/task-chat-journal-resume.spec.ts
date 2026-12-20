import { test, expect } from "@playwright/test";
import type { WebSocket as PwWebSocket } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { readClientCacheStore, readTaskEventRows } from "./helpers/client-db";
import { captureBackgroundErrors } from "./helpers/background-errors";

/**
 * Reopening a task with many events resumes via the IndexedDB journal's
 * certified cursor (`taskMeta.resumeAfter`, advanced only by a server
 * `replayComplete` marker in `use-task-ui-events.ts`) instead of
 * re-streaming the whole history.
 */
test.describe("Task chat resume via IndexedDB journal cursor", () => {
  test.describe.configure({ mode: "serial" });

  const EVENT_COUNT = 15;

  /** Current concise presentation keeps directed coordinator inputs as one
   * readable row per message. These events must not collapse into passive
   * activity, because the assignment preview is the conversation content. */
  async function expectSystemInputs(page: import("@playwright/test").Page): Promise<void> {
    const assignments = page.getByRole("button", { name: /^Assignment event #\d+$/ });
    await expect(assignments).toHaveCount(EVENT_COUNT, { timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Assignment event #0" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: `Assignment event #${String(EVENT_COUNT - 1)}` }),
    ).toBeVisible();
  }

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let taskId = "";
  let coordinatorAgentId = 0;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-journal-resume-${unique}@example.com`,
      password: "password12345",
      handle: `pwjournalresume-${unique}`,
      organizationHandle: `journal-resume-e2e-org-${unique}`,
    });
  });

  test("setup: task with many SystemInput events", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `journal-resume-${unique}`,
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
      title: "Many-event task",
      content: "content",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    taskId = task.id;

    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: role.id,
      wireName: "coordinator",
      state: "unknown",
    });
    coordinatorAgentId = coordinator.agentId;

    for (let i = 0; i < EVENT_COUNT; i++) {
      await client.e2e.injectSystemInput.mutate({
        projectId,
        taskId,
        agentId: coordinatorAgentId,
        kind: "assignment",
        text: `event #${String(i)}`,
      });
    }
  });

  test("first open streams and journals the full history; reopen resumes via ?after= with few new frames", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const firstOpenSockets: string[] = [];
    page.on("websocket", (ws: PwWebSocket) => {
      if (ws.url().includes("/ws/ui")) firstOpenSockets.push(ws.url());
    });

    // The flat `/projects/:id/tasks/:id` route was removed by the human-readable
    // URL refactor; resolve the id → pretty `/{account}/{project}/{number}` via
    // the internal go-redirect (same as the other transcript specs).
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await expectSystemInputs(page);

    // First-ever open for this task in a fresh browser context has no stored
    // journal cursor — the initial `/ws/ui` connect must NOT carry `after=`.
    expect(firstOpenSockets.length).toBeGreaterThan(0);
    expect(firstOpenSockets[0]).not.toContain("after=");

    // Give the 16ms journal-flush batching a moment to land in IndexedDB
    // before reloading.
    await expect
      .poll(async () => (await readTaskEventRows(page)).filter((r) => r.taskId === taskId).length, {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(EVENT_COUNT);

    const resumeAfter = async () =>
      (await readClientCacheStore<{ taskId: string; resumeAfter?: string }>(page, "taskMeta")).find(
        (row) => row.taskId === taskId,
      )?.resumeAfter;
    await expect.poll(resumeAfter, { timeout: 10_000 }).toBeTruthy();
    const certified = await resumeAfter();

    // Reload = a fresh JS context, so the in-memory `taskEventCache` is gone
    // and the hook must fall back to the IndexedDB-stored cursor.
    const reopenSockets: string[] = [];
    page.on("websocket", (ws: PwWebSocket) => {
      if (ws.url().includes("/ws/ui")) reopenSockets.push(ws.url());
    });
    await page.reload();

    // The chat still shows the full history immediately (hydrated from the
    // journal), well before/independent of the `/ws/ui` catch-up completing —
    // and exactly EVENT_COUNT, not doubled by a redundant re-stream on top of
    // the journal-restored rows.
    await expectSystemInputs(page);

    await expect.poll(() => reopenSockets.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const reopenUrl = reopenSockets[0];
    expect(reopenUrl).toBeDefined();
    expect(reopenUrl).toContain("after=");
    // The cursor carried on the wire is exactly the certified one stored by
    // the first visit — not a full "start from scratch" reconnect.
    expect(new URL(reopenUrl ?? "").searchParams.get("after")).toBe(certified);
    await expect(page.getByTestId("right-sidebar-task-loading")).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(page.getByTestId("task-sync-status")).toHaveCount(0, { timeout: 10_000 });
    await page.screenshot({
      path: "test-results/checkpoint-d-journal-resume.png",
      animations: "disabled",
    });
  });
});
