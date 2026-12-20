import { expect, test } from "@playwright/test";
import { seedCommandFixture, fillCommandEditor } from "./helpers/command-fixture";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { openQuickCreate, revealRowControl } from "./helpers/sidebar";
import { createE2eMcpClient } from "./helpers/mcp";
import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { sealForAccount } from "./helpers/sealed-secrets";

test.describe("Manager conversational tasks", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request, baseURL }) => {
    test.setTimeout(120_000);
    if (!baseURL) throw new Error("baseURL missing");
    fixture = await seedCommandFixture(browser, request, baseURL, {
      ProviderOp: {
        validateCredentials: () => ({
          ok: true,
          value: { login: "fixture-owner", email: "fixture-owner@unc.invalid", repoId: "1" },
        }),
        probe: () => ({
          ok: true,
          value: { gitProvider: "github", defaultBranch: "master", repoId: "1" },
        }),
        // Creating a GitHub-backed project registers its webhook through the runtime.
        registerWebhook: () => ({ ok: true, value: { id: "manager-agent-hook" } }),
      },
    });
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  test("project page composer creates and starts a manager → close", async ({ page, baseURL }) => {
    // A new project's Manager role is claude/opus, and the fake runtime's first
    // handshake (which rewrites unadvertised role models) leaves it alone.
    const project = await fixture.client.project.get.query({ id: fixture.projectId });
    if (!project.managerRoleId) throw new Error("manager role missing");
    expect(
      (
        await fixture.client.role.get.query({
          projectId: fixture.projectId,
          id: project.managerRoleId,
        })
      )?.agent,
    ).toEqual({ type: "claude", model: "opus" });
    await loginViaApi(page, fixture.user);
    await gotoResolved(page, `${baseURL}/api/go/project/${fixture.projectId}`);
    const composer = page.getByTestId("project-manager-composer");
    await expect(composer.getByTestId("quick-create-deliverable-toggle")).toHaveCount(0);
    const send = composer.getByTestId("project-manager-send");
    await expect(send).toBeDisabled();
    await fillCommandEditor(
      page,
      "Discuss the release checklist",
      '[data-testid="project-manager-composer"] [contenteditable="true"]',
    );
    const commandsBefore = fixture.runtime.commands().length;
    await send.click();
    await expect(page).toHaveURL(/\/\d+$/);
    await expect(page.getByTestId("task-setup-primary")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-result-row")).toHaveCount(0);
    const findManager = async () =>
      (
        await fixture.client.task.list.query({
          projectId: fixture.projectId,
          kinds: ["manager"],
        })
      ).find((task) => task.title === "Discuss the release checklist");
    await expect.poll(findManager).toBeTruthy();
    const manager = await findManager();
    if (!manager) throw new Error("the brief did not title the manager");
    expect(
      (await fixture.client.task.get.query({ projectId: fixture.projectId, id: manager.id }))
        ?.content,
    ).toBe("Discuss the release checklist");
    // The coordinator's first input is the assignment alone: it reads the task,
    // whose content is the brief, before anything else reaches it.
    const spawn = await fixture.runtime.waitForCommand(
      (command): command is Extract<typeof command, { type: "SpawnAgent" }> =>
        command.type === "SpawnAgent",
      { after: commandsBefore },
    );
    expect(spawn.adapterType).toBe("claude");
    expect(spawn.config.model).toBe("opus");
    await fixture.runtime.emitAgentSpawned(spawn, { pid: 7070 });
    await fixture.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });
    const firstInput = await fixture.runtime.waitForCommand(
      (command): command is Extract<typeof command, { type: "SendInput" }> =>
        command.type === "SendInput" && command.agentId === spawn.agentId,
      { after: commandsBefore },
    );
    expect(firstInput.text).toContain(`read unc://`);
    expect(firstInput.text).toContain(`/task/${String(manager.number)}\``);
    expect(firstInput.text).not.toContain("Discuss the release checklist");
    await expect(page.getByTestId(`sidebar-task-manager-icon-${manager.id}`).first()).toBeVisible();
    // Roles a regular task could add: a Manager task still offers none of them.
    for (const isValidator of [false, true]) {
      await fixture.client.role.create.mutate({
        projectId: fixture.projectId,
        name: isValidator ? "Probe-Reviewer" : "Probe-Worker",
        description: "Joinable on a regular task",
        systemPrompt: "Probe",
        agent: { type: "claude", model: "claude" },
        isValidator,
      });
    }
    await page.reload();
    await expect(page.getByTestId(`sidebar-task-manager-icon-${manager.id}`).first()).toBeVisible();
    await expect(page.getByTestId("sidebar-agents-add")).toHaveCount(0);
    // Without a Result the footer has no Complete control; Archive offers Close
    // next to Cancel, and Close completes the conversation without a final Result.
    await expect(page.getByTestId("sidebar-complete-task")).toHaveCount(0);
    const archive = page.getByRole("button", { name: "Archive", exact: true });
    await expect(archive).toBeEnabled();
    await archive.click();
    const archiveDialog = page.getByRole("alertdialog", { name: "Close or cancel task?" });
    await expect(archiveDialog).toBeVisible();
    await expect(archiveDialog).toContainText("the latest accepted Result, if any, becomes final");
    await expect(archiveDialog.getByTestId("sidebar-archive-cancel")).toBeVisible();
    await archiveDialog.getByTestId("sidebar-archive-close").click();
    await expect
      .poll(
        async () =>
          (
            await fixture.client.task.snapshot.query({
              projectId: fixture.projectId,
              taskId: manager.id,
            })
          )?.taskState,
      )
      .toMatchObject({ phase: "closed", outcome: "success", closure: { cause: "user" } });
  });

  test("a Manager role agent change applies to the next composer-started manager", async ({
    page,
    baseURL,
  }) => {
    // The fixture project, not a new one: an extra project would add a live
    // sidebar group under every other test sharing this account.
    const project = await fixture.client.project.get.query({ id: fixture.projectId });
    const managerRoleId = project.managerRoleId;
    if (!managerRoleId) throw new Error("manager role missing");
    await fixture.client.role.update.mutate({
      projectId: fixture.projectId,
      id: managerRoleId,
      agent: { type: "claude", model: "sonnet" },
    });
    try {
      await loginViaApi(page, fixture.user);
      await gotoResolved(page, `${baseURL}/api/go/project/${fixture.projectId}`);
      await fillCommandEditor(
        page,
        "Plan the model rollout",
        '[data-testid="project-manager-composer"] [contenteditable="true"]',
      );
      const commandsBefore = fixture.runtime.commands().length;
      await page
        .getByTestId("project-manager-composer")
        .getByTestId("project-manager-send")
        .click();
      const spawn = await fixture.runtime.waitForCommand(
        (command): command is Extract<typeof command, { type: "SpawnAgent" }> =>
          command.type === "SpawnAgent",
        { after: commandsBefore },
      );
      expect(spawn.adapterType).toBe("claude");
      expect(spawn.config.model).toBe("sonnet");

      // Close the conversation so it leaves no live row behind.
      await fixture.runtime.emitAgentSpawned(spawn, { pid: 7071 });
      await fixture.runtime.sendSignal({
        type: "AgentStateChanged",
        agentId: spawn.agentId,
        state: { newState: "idle" },
      });
      const findManager = async () =>
        (
          await fixture.client.task.list.query({
            projectId: fixture.projectId,
            kinds: ["manager"],
          })
        ).find((task) => task.title === "Plan the model rollout");
      await expect.poll(findManager).toBeTruthy();
      const manager = await findManager();
      if (!manager) throw new Error("the brief did not title the manager");
      await fixture.client.task.updateStatus.mutate({
        projectId: fixture.projectId,
        id: manager.id,
        ...(await renderedAbandonActionCredentials(fixture.client, fixture.projectId, manager.id)),
      });
      await expect
        .poll(
          async () =>
            (
              await fixture.client.task.snapshot.query({
                projectId: fixture.projectId,
                taskId: manager.id,
              })
            )?.taskState,
        )
        .toMatchObject({ phase: "closed", outcome: "abandoned" });
    } finally {
      await fixture.client.role.update.mutate({
        projectId: fixture.projectId,
        id: managerRoleId,
        agent: { type: "claude", model: "opus" },
      });
    }
  });

  test("optional Result appears in the manager right rail", async ({ page, baseURL }) => {
    const created = await fixture.client.task.createManager.mutate({
      brief: "Coordinate the project",
      projectId: fixture.projectId,
      commandId: crypto.randomUUID(),
    });
    const taskId = created.taskId;
    await fixture.client.e2e.setTaskStatePreset.mutate({
      projectId: fixture.projectId,
      taskId,
      preset: "executing",
    });
    const project = await fixture.client.project.get.query({ id: fixture.projectId });
    if (!project.managerRoleId) throw new Error("manager role missing");
    await fixture.client.e2e.injectAgent.mutate({
      projectId: fixture.projectId,
      taskId,
      roleId: project.managerRoleId,
      wireName: "coordinator",
      state: "idle",
      runtimeId: fixture.runtime.runtimeId,
      pid: 4243,
      seedLifecycle: true,
    });
    await fixture.openTask(page, taskId);
    await expect(page.getByTestId("sidebar-result-row")).toHaveCount(0);
    const task = await fixture.client.task.get.query({ projectId: fixture.projectId, id: taskId });
    if (!task || !baseURL) throw new Error("task or baseURL missing");
    const mcp = await createE2eMcpClient(baseURL, {
      projectId: fixture.projectId,
      task: `task_${task.number}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const document = await fixture.client.document.create.mutate({
      projectId: fixture.projectId,
      placement: "task",
      taskId,
      title: "Manager delivery",
      kind: "general",
      body: "Durable delivery evidence",
      rationale: "Deliver the requested report",
    });
    await mcp.callToolText("submit_result", {
      command_id: crypto.randomUUID(),
      summary: "Manager delivery evidence",
      include: [document.resultRef],
    });
    await expect(page.getByTestId("sidebar-result-row")).toBeVisible();
    // An open Result blocks Close: Archive offers only cancellation.
    const archive = page.getByRole("button", { name: "Archive", exact: true });
    await archive.click();
    const cancelOnly = page.getByRole("alertdialog", { name: "Archive task?" });
    await expect(cancelOnly.getByTestId("sidebar-archive-cancel")).toBeVisible();
    await expect(cancelOnly.getByTestId("sidebar-archive-close")).toHaveCount(0);
    // An outside press dismisses it like Nevermind.
    await page.mouse.click(5, 5);
    await expect(cancelOnly).toHaveCount(0);
    await page.getByTestId("sidebar-result-open").click();
    const panel = page.getByTestId("result-panel");
    await expect(page.getByText("Manager delivery evidence", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Accept", exact: true }).click();
    await expect
      .poll(async () =>
        (
          await fixture.client.task.actions.query({ projectId: fixture.projectId, taskId })
        )?.availableActions.some((action) => action.kind === "close_conversation"),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    // The accepted checkpoint leaves the conversation open and makes Close available.
    expect(
      (await fixture.client.task.snapshot.query({ projectId: fixture.projectId, taskId }))
        ?.taskState.phase,
    ).toBe("execute");
    await archive.click();
    const choices = page.getByRole("alertdialog", { name: "Close or cancel task?" });
    await expect(choices.getByTestId("sidebar-archive-cancel")).toHaveText("Cancel task");
    await choices.getByTestId("sidebar-archive-close").click();
    await expect
      .poll(
        async () =>
          (await fixture.client.task.snapshot.query({ projectId: fixture.projectId, taskId }))
            ?.taskState,
      )
      .toMatchObject({ phase: "closed", outcome: "success" });
    expect(
      (
        await fixture.client.task.resultSlice.query({ projectId: fixture.projectId, taskId })
      ).winningAcceptedResult?.attempts.at(-1)?.summary,
    ).toBe("Manager delivery evidence");
  });

  test('repo "+" offers Manager, fits 390px, and creates a distinct conversation', async ({
    page,
    baseURL,
  }, info) => {
    const project = await fixture.client.project.createForAccount.mutate({
      accountId: fixture.user.organizationId,
      slug: `mobile-manager-${Date.now()}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(
        fixture.client,
        fixture.user.organizationId,
        "test-placeholder-token",
      ),
    });
    if (!project) throw new Error("project missing");
    const onboardingTasks = await fixture.client.task.list.query({
      projectId: project.id,
      kinds: ["manager"],
    });
    const onboarding = new Set(onboardingTasks.map((task) => task.id));
    expect(onboarding.size).toBe(3);
    // A standard and a collab workflow offer every Type: Code, Other, Collab and
    // Manager all share the 390px toggle.
    const role = await fixture.client.role.create.mutate({
      projectId: project.id,
      name: "Builder",
      description: "Builds",
      systemPrompt: "Build",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role missing");
    await fixture.client.workflow.create.mutate({
      projectId: project.id,
      name: "Build",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    await fixture.client.workflow.create.mutate({
      projectId: project.id,
      name: "Collab",
      coordinatorRoleId: role.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    await loginViaApi(page, fixture.user);
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoResolved(page, `${baseURL}/api/go/project/${project.id}`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    // A Manager backlog row is laid out like any draft: a blank dot column,
    // its `#N`, and its × at the right end over the title.
    const [backlogManager] = onboardingTasks;
    if (!backlogManager) throw new Error("onboarding manager missing");
    // The project page lists the same task with ordinary rows; scope to the pane.
    const backlog = page.getByTestId(`sidebar-unlabeled-group-${project.id}`);
    const backlogRow = backlog.getByTestId(`sidebar-task-link-${backlogManager.id}`);
    await expect(backlogRow).toBeVisible();
    await expect(backlogRow).toContainText(`#${String(backlogManager.number)}`);
    const backlogArchive = backlog.getByTestId(`sidebar-task-archive-${backlogManager.id}`);
    await revealRowControl(backlogRow, backlogArchive);
    const rowBox = await backlogRow.boundingBox();
    const archiveBox = await backlogArchive.boundingBox();
    if (!rowBox || !archiveBox) throw new Error("backlog row geometry missing");
    expect(archiveBox.x).toBeGreaterThan(rowBox.x + rowBox.width / 2);
    await openQuickCreate(page, project.id);
    const toggle = page.getByTestId("quick-create-deliverable-toggle");
    await expect(toggle.getByRole("button")).toHaveCount(4);
    const bounds = await toggle.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const r = button.getBoundingClientRect();
        return { left: r.left, right: r.right };
      }),
    );
    const popover = await page.locator('[data-slot="popover-content"]').boundingBox();
    if (!popover) throw new Error("popover missing");
    for (const bound of bounds) {
      expect(bound.left).toBeGreaterThanOrEqual(popover.x + 8);
      expect(bound.right).toBeLessThanOrEqual(popover.x + popover.width - 8);
      expect(bound.left).toBeGreaterThanOrEqual(8);
      expect(bound.right).toBeLessThanOrEqual(382);
    }
    await toggle.getByRole("button", { name: "Manager", exact: true }).click();
    await expect(toggle.getByRole("button", { name: "Manager", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // One Manager workflow: no control, no label, and not the general empty state.
    const popoverContent = page.locator('[data-slot="popover-content"]');
    await expect(page.getByRole("combobox", { name: "Workflow" })).toHaveCount(0);
    await expect(page.getByTestId("quick-create-no-workflows")).toHaveCount(0);
    await expect(popoverContent.getByText("Manager", { exact: true })).toHaveCount(1);
    await page.screenshot({
      path: info.outputPath("manager-quick-create-390.png"),
      fullPage: true,
    });
    await fillCommandEditor(page, "Plan a release");
    await page.getByRole("button", { name: "Create & open", exact: true }).click();
    await expect(page).toHaveURL(/\/\d+$/);
    // "+" creates into setup; Go is the user's.
    await expect(page.getByTestId("task-setup-primary")).toBeVisible();
    const firstUrl = page.url();
    const managers = async () =>
      (await fixture.client.task.list.query({ projectId: project.id, kinds: ["manager"] })).filter(
        (task) => !onboarding.has(task.id),
      );
    await expect
      .poll(async () => (await managers()).map((task) => task.title))
      .toEqual(["Plan a release"]);
    const [first] = await managers();
    if (!first) throw new Error("first repository manager missing");
    expect(first.projectId).toBe(project.id);
    expect(first.kind).toBe("manager");
    expect(new URL(firstUrl).pathname).toMatch(new RegExp(`/${first.number}$`));

    await gotoResolved(page, `${baseURL}/api/go/project/${project.id}`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    await openQuickCreate(page, project.id);
    await toggle.getByRole("button", { name: "Manager", exact: true }).click();
    await fillCommandEditor(page, "Plan another release");
    await page.getByRole("button", { name: "Create & open", exact: true }).click();
    await expect(page).toHaveURL(/\/\d+$/);
    await expect(page).not.toHaveURL(firstUrl);
    await expect(page.getByTestId("task-setup-primary")).toBeVisible();
    await expect.poll(async () => (await managers()).length).toBe(2);
    const conversations = await managers();
    expect(new Set(conversations.map((task) => task.id)).size).toBe(2);
    expect(conversations.map((task) => task.title).sort()).toEqual([
      "Plan a release",
      "Plan another release",
    ]);
    for (const conversation of conversations) {
      expect(conversation.projectId).toBe(project.id);
      expect(conversation.kind).toBe("manager");
    }
  });

  test("a refused Go keeps the one created manager in setup and clears the composer", async ({
    page,
    baseURL,
  }) => {
    await loginViaApi(page, fixture.user);
    await gotoResolved(page, `${baseURL}/api/go/project/${fixture.projectId}`);
    const composerSelector = '[data-testid="project-manager-composer"] [contenteditable="true"]';
    const brief = `Refused start ${crypto.randomUUID()}`;
    const titled = async () =>
      (
        await fixture.client.task.list.query({ projectId: fixture.projectId, kinds: ["manager"] })
      ).filter((task) => task.title === brief);
    const gate = await gateCommandProcedure(page, "task.startTask");
    gate.release("refuse");
    try {
      await fillCommandEditor(page, brief, composerSelector);
      await page.getByTestId("project-manager-send").click();
      await expect(page.locator("[data-sonner-toast]")).toContainText(REFUSAL_MESSAGE);
      await expect(page).toHaveURL(/\/\d+$/);
      await expect(page.getByTestId("task-setup-primary")).toBeVisible();
      expect(gate.calls).toHaveLength(1);
      await expect.poll(async () => (await titled()).length).toBe(1);
      const [created] = await titled();
      expect(
        (
          await fixture.client.task.get.query({
            projectId: fixture.projectId,
            id: created?.id ?? "",
          })
        )?.state.phase,
      ).toBe("setup");
      await gotoResolved(page, `${baseURL}/api/go/project/${fixture.projectId}`);
      await expect(page.locator(composerSelector)).toHaveText("");
      expect(await titled()).toHaveLength(1);
    } finally {
      await gate.dispose();
    }
  });

  test("a lost create response retries into the same manager", async ({ page, baseURL }) => {
    await loginViaApi(page, fixture.user);
    await gotoResolved(page, `${baseURL}/api/go/project/${fixture.projectId}`);
    const composerSelector = '[data-testid="project-manager-composer"] [contenteditable="true"]';
    const brief = `Lost create ${crypto.randomUUID()}`;
    const titled = async () =>
      (
        await fixture.client.task.list.query({ projectId: fixture.projectId, kinds: ["manager"] })
      ).filter((task) => task.title === brief);
    const commandIds: string[] = [];
    let lose = true;
    const lostResponse = async (route: import("@playwright/test").Route) => {
      const request = route.request();
      if (request.method() !== "POST" || !request.url().includes("task.createManager"))
        return route.fallback();
      const inputs = JSON.parse(request.postData() ?? "{}") as Record<
        string,
        { json?: { commandId?: string } }
      >;
      for (const input of Object.values(inputs))
        if (input.json?.commandId) commandIds.push(input.json.commandId);
      if (!lose) return route.fallback();
      lose = false;
      // The server commits the creation; the browser never sees the answer.
      await route.fetch();
      await route.abort("connectionfailed");
    };
    await page.route("**/api/trpc/**", lostResponse);
    try {
      await fillCommandEditor(page, brief, composerSelector);
      const send = page.getByTestId("project-manager-send");
      await send.click();
      await expect.poll(async () => (await titled()).length).toBe(1);
      await expect(page.locator(composerSelector)).toContainText(brief);
      await expect(send).toBeEnabled();
      await send.click();
      await expect(page).toHaveURL(/\/\d+$/);
      expect(commandIds).toHaveLength(2);
      expect(commandIds[1]).toBe(commandIds[0]);
      const [created] = await titled();
      if (!created) throw new Error("manager missing");
      expect(new URL(page.url()).pathname).toMatch(new RegExp(`/${String(created.number)}$`));
      expect(await titled()).toHaveLength(1);
    } finally {
      await page.unroute("**/api/trpc/**", lostResponse);
    }
  });

  test("Getting started appears once onboarding closes and follows project data", async ({
    page,
    baseURL,
  }) => {
    const project = await fixture.client.projectRemotes.createForAccount.mutate({
      accountId: fixture.user.organizationId,
      slug: `onboarding-${Date.now()}`,
    });
    if (!project) throw new Error("project missing");
    const onboarding = await fixture.client.task.list.query({
      projectId: project.id,
      kinds: ["manager"],
    });
    expect(onboarding.map((task) => task.title).sort()).toEqual([
      "Propose initial memory kinds and document kinds for this project",
      "Propose initial roles and workflows for this project",
      "Seed the project's initial memories",
    ]);
    await loginViaApi(page, fixture.user);
    await gotoResolved(page, `${baseURL}/api/go/project/${project.id}`);
    const list = page.getByTestId("project-manager-tasks");
    const setup = page.getByTestId("project-manager-setup");
    for (const task of onboarding) await expect(list).toContainText(task.title);
    await expect(setup).toHaveCount(0);
    for (const task of onboarding)
      await fixture.client.task.updateStatus.mutate({
        projectId: project.id,
        id: task.id,
        ...(await renderedAbandonActionCredentials(fixture.client, project.id, task.id)),
      });
    await expect(setup).toBeVisible();
    const workflowsStep = page.getByTestId("manager-setup-step-workflows");
    await expect(workflowsStep).not.toHaveAttribute("data-done", "");
    const role = await fixture.client.role.create.mutate({
      projectId: project.id,
      name: "Builder",
      description: "Builds",
      systemPrompt: "Build",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role missing");
    await fixture.client.workflow.create.mutate({
      projectId: project.id,
      name: "Build",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    await expect(workflowsStep).toHaveAttribute("data-done", "");

    // Memory off drops the memory steps; the onboarding tasks already made stay as they are.
    await expect(page.getByTestId("manager-setup-step-memories")).toBeVisible();
    await fixture.client.project.update.mutate({ id: project.id, memoryEnabled: false });
    await expect(page.getByTestId("manager-setup-step-memories")).toHaveCount(0);
    await expect(page.getByTestId("manager-setup-step-kinds")).toContainText("Document kinds");
  });

  test("a memory-off project starts without memory onboarding", async () => {
    const project = await fixture.client.projectRemotes.createForAccount.mutate({
      accountId: fixture.user.organizationId,
      slug: `memory-off-${Date.now()}`,
      memoryEnabled: false,
    });
    if (!project) throw new Error("project missing");
    const onboarding = await fixture.client.task.list.query({
      projectId: project.id,
      kinds: ["manager"],
    });
    expect(onboarding.map((task) => task.title).sort()).toEqual([
      "Propose initial document kinds for this project",
      "Propose initial roles and workflows for this project",
    ]);
  });
});
