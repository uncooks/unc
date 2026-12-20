import { expect, test } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { expectCoordinatorFilter, gotoResolved } from "./helpers/nav";
import { connectFakeRuntime } from "./helpers/fake-runtime";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

test.describe("Slack messages in the transcript", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-channel-message-${unique}@example.com`,
      password: "password12345",
      handle: `pw-channel-message-${unique}`,
      organizationHandle: `channel-message-e2e-${unique}`,
    });
  });

  test("renders the core input as one attributed user turn on narrow and wide surfaces", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await page.setViewportSize({ width: 900, height: 700 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      origin,
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );

    const suffix = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `card-${suffix}`,
    });
    if (!project) throw new Error("failed to create project");
    const coordinator = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Coordinates channel message tasks",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "sonnet" },
    });
    if (!coordinator) throw new Error("failed to create coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "collab",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!workflow) throw new Error("failed to create collab workflow");
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `card-task-${suffix}`,
      title: "Slack messages as user turns",
      content: "Slack-origin transcript rendering",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: task.id,
      preset: "executing",
    });
    const self = await client.user.getSelf.query();
    if (!self) throw new Error("missing authenticated input author");
    const prose = "Core Slack input reaches the transcript.";
    await client.e2e.injectSystemInput.mutate({
      projectId: project.id,
      taskId: task.id,
      kind: "assignment",
      senderUserId: self.id,
      senderWire: `user_${seed.handle}`,
      text: prose,
      body: prose,
    });
    for (const { width, dark } of [
      { width: 390, dark: false },
      { width: 900, dark: true },
    ]) {
      await page.setViewportSize({ width, height: 700 });
      await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
      await page.evaluate(
        (useDark) => document.documentElement.classList.toggle("dark", useDark),
        dark,
      );
      const row = page.getByTestId("directed-message");
      await expect(row).toHaveCount(1, { timeout: 20_000 });
      await expect(row).toContainText(prose);
      await expect(row.locator("[data-user-bubble='true']")).toHaveCount(1);
    }
  });
});

for (const surface of ["native", "slack"] as const) {
  test(`${surface} handoff creates once and returns through the source conversation`, async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `handoff-${suffix}@example.com`,
      password: "password12345",
      handle: `handoff-${suffix}`,
      organizationHandle: `handoff-${suffix}`,
    });
    await loginViaApi(page, seed);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const roles = [
      {
        name: "Coordinator",
        description: "Coordinates handoffs",
        systemPrompt: "Coordinate the task",
        adapter: "claude" as const,
        model: "sonnet",
      },
    ];
    const source = await client.e2e.seedBehavioralScenario.mutate({
      accountId: seed.organizationId,
      slug: `source-${suffix}`,
      roles,
      workflow: {
        name: "Conversation",
        coordinatorRole: "Coordinator",
        roleNames: [],
        isCollabWorkflow: true,
      },
      repo: null,
      tasks: [
        {
          slug: "conversation",
          title: "Handoff source conversation",
          content: "Delegate implementation",
          deliverable: "answer",
          requirePlanApproval: false,
        },
      ],
    });
    const target = await client.e2e.seedBehavioralScenario.mutate({
      accountId: seed.organizationId,
      slug: `target-${suffix}`,
      roles,
      workflow: { name: "Implementation", coordinatorRole: "Coordinator", roleNames: [] },
      repo: {
        repoUrl: "https://github.com/fixture/handoff",
        forgeRepoId: "1",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: "fixture-token",
      },
      tasks: [],
    });
    await client.project.addLink.mutate({
      projectId: source.projectId,
      targetProjectId: target.projectId,
    });
    const taskId = source.tasks[0]?.id;
    if (!taskId) throw new Error("missing source task");
    await client.e2e.setTaskStatePreset.mutate({
      projectId: source.projectId,
      taskId,
      preset: "executing",
    });
    let bindingId: string | undefined;
    if (surface === "slack") {
      const binding = await client.e2e.seedSlackIntegration.mutate({
        projectId: source.projectId,
        runtimeId: null,
        workflowId: source.workflowId,
        externalWorkspaceId: `T_${suffix}`,
        botToken: "xoxb-fixture",
        signingSecret: "fixture-signing-secret",
        botUserId: "U_BOT",
      });
      bindingId = binding.id;
    }
    const input = {
      projectId: source.projectId,
      taskId,
      targetProjectId: target.projectId,
      workflowId: target.workflowId,
      surface,
      bindingId,
    };
    await expect(
      client.e2e.driveHandoffFixture.mutate({ ...input, step: "create" }),
    ).rejects.toThrow("no eligible runtime can run workflow Implementation in the target project");
    expect(await client.task.list.query({ projectId: target.projectId })).toEqual([]);
    const runtime = await connectFakeRuntime(client, projectBaseURL(), {
      name: `handoff-runtime-${suffix}`,
      ackCommands: true,
    });
    let first: Awaited<ReturnType<typeof client.e2e.driveHandoffFixture.mutate>>;
    try {
      first = await client.e2e.driveHandoffFixture.mutate({ ...input, step: "create" });
    } finally {
      await runtime.close();
    }
    expect(first.created).toMatchObject({ started: false, runtime: `handoff-runtime-${suffix}` });
    const pinned = await client.task.get.query({
      projectId: target.projectId,
      id: first.created.taskId,
    });
    expect(pinned).toMatchObject({ runtimeId: runtime.runtimeId });
    const replay = await client.e2e.driveHandoffFixture.mutate({ ...input, step: "create" });
    expect(replay.created.taskId).toBe(first.created.taskId);
    expect(replay.created.created).toBe(false);
    await client.e2e.driveHandoffFixture.mutate({ ...input, step: "started" });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: target.projectId,
      taskId: first.created.taskId,
      preset: "executing",
    });
    const terminal = await client.e2e.driveHandoffFixture.mutate({
      ...input,
      step: surface === "slack" ? "accept" : "cancel",
    });
    expect(terminal.handoff?.returnState).toBe("enqueued");
    expect(terminal.pending).toHaveLength(1);
    const handoffNotices = terminal.outbox.filter((row) =>
      row.notice.notice?.kind.startsWith("handoff_"),
    );
    if (surface === "slack") {
      if (!bindingId || !terminal.handoff) throw new Error("missing Slack handoff identity");
      const deliveryScope = {
        projectId: target.projectId,
        sourceProjectId: source.projectId,
        sourceTaskId: taskId,
        targetTaskId: first.created.taskId,
        integrationId: bindingId,
      };
      // Fixture advances are bounded global passes; observe this handoff's confirmed sends.
      await expect
        .poll(
          async () => {
            await client.e2e.advanceHandoffDelivery.mutate({
              projectId: source.projectId,
              targetTaskId: first.created.taskId,
            });
            const delivery = await client.e2e.inspectHandoffDelivery.query(deliveryScope);
            return {
              handoff: delivery.handoff,
              notices: delivery.outbox
                .map(({ notice, status, providerMessageId }) => ({
                  notice,
                  status,
                  providerMessageId,
                }))
                .sort((left, right) => (left.notice ?? "").localeCompare(right.notice ?? "")),
            };
          },
          { timeout: 20_000 },
        )
        .toEqual({
          handoff: {
            id: terminal.handoff.id,
            terminalStatus: "completed",
            returnState: "enqueued",
            pendingInputId: terminal.handoff.pendingInputId,
          },
          notices: ["handoff_created", "handoff_result_returned", "handoff_started"].map(
            (notice) => ({
              notice,
              status: "sent",
              providerMessageId: expect.any(String),
            }),
          ),
        });
    }
    // A native task has no channel, so its handoff notices live only in the transcript.
    else expect(handoffNotices).toEqual([]);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await expect(page.getByRole("button", { name: /Task update/ }).first()).toBeVisible();
    await expectCoordinatorFilter(page);
    const group = page.getByRole("button", { name: /[0-9]+ × Task update/ });
    if (await group.isVisible()) await group.click();
    const updates = page.getByRole("button", { name: /^Task update/ });
    await expect(updates.first()).toBeVisible();
    for (const update of await updates.all()) await update.click();
    await expect(
      page
        .getByText(
          surface === "slack" ? "Private accepted implementation Result." : "Task cancelled.",
          { exact: false },
        )
        .first(),
    ).toBeVisible({
      timeout: 20_000,
    });
    const artifact = page.getByRole("button", {
      name: /^(?:Task|Subtask): Browser handoff implementation$/,
    });
    await expect(artifact).toBeVisible();
    await artifact.click();
    await expect(page.getByRole("dialog")).toContainText("Browser handoff implementation");
    if (surface === "slack") {
      if (!bindingId) throw new Error("missing Slack binding");
      const controls = await client.e2e.getSlackCoreRenderedControls.query({
        projectId: source.projectId,
        taskId,
        integrationId: bindingId,
      });
      expect(JSON.stringify(controls)).toContain("Private accepted implementation Result.");
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${first.created.taskId}`);
    const panelToggle = page.getByRole("button", { name: "Open task panel" });
    await expect(panelToggle).toBeVisible();
    await panelToggle.click();
    await expect(page.getByRole("dialog", { name: "Task panel", exact: true })).toBeVisible();
    const sourceArtifact = page.getByRole("button", {
      name: /^(?:Task|Subtask): Source: Handoff source conversation$/,
    });
    await expect(sourceArtifact).toBeVisible();
    await sourceArtifact.scrollIntoViewIfNeeded();
    await expect(sourceArtifact).toBeInViewport();
    await page.screenshot({
      path: test.info().outputPath(`${surface}-default-sidebar-source-390.png`),
    });
    await sourceArtifact.click();
    const sourceDrawer = page.getByRole("dialog").last();
    await expect(sourceDrawer).toContainText("Handoff source conversation");
    // The handoff row's title is the drawer's context fact.
    await expect(sourceDrawer.getByTestId("task-drawer-context")).toHaveText(
      "Source: Handoff source conversation",
    );
    const openSource = sourceDrawer.getByTestId("task-drawer-open-full-page");
    await expect(openSource).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${surface}-source-provenance-390.png`) });
    await openSource.click();
    await expect(page).toHaveURL(new RegExp(`/source-${suffix}/`));
    // Dismiss the nested artifact and mobile panel after following the task link.
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-slot="drawer-content"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-slot="mobile-drawer"][data-state="open"]')).toHaveCount(0);
    const sourcePanel = page.getByRole("button", { name: "Open task panel" });
    await expect(sourcePanel).toBeVisible();
    await sourcePanel.click();
    await expect(artifact).toBeVisible();
    await artifact.click();
    const targetDrawer = page.getByRole("dialog").last();
    await expect(targetDrawer.getByTestId("task-drawer-open-full-page")).toBeVisible();
    await expect(targetDrawer).toContainText("Implement the browser handoff slice.");
    await client.project.removeLink.mutate({
      projectId: source.projectId,
      targetProjectId: target.projectId,
    });
    await expect(targetDrawer).toContainText("Development task unavailable");
    await expect(targetDrawer.getByTestId("task-drawer-open-full-page")).toHaveCount(0);
    await expect(targetDrawer).not.toContainText("Implement the browser handoff slice.");
    const postRevocationTargetReads: string[] = [];
    page.on("request", (request) => {
      const url = decodeURIComponent(request.url());
      if (url.includes("/api/trpc/") && url.includes(first.created.taskId))
        postRevocationTargetReads.push(url);
    });
    await client.task.update.mutate({
      projectId: target.projectId,
      taskId: first.created.taskId,
      title: "POST-UNLINK-CONTENT-SENTINEL",
    });
    await page.waitForLoadState("networkidle");
    await expect(targetDrawer).not.toContainText("POST-UNLINK-CONTENT-SENTINEL");
    expect(postRevocationTargetReads).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`${surface}-revoked-drawer-390.png`) });
  });
}
