import { expect, test } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { hoverProjectRow, openProjectSettings } from "./helpers/sidebar";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { gotoResolved } from "./helpers/nav";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

test("an owner grants, sees, and removes explicit cross-project read access", async ({
  page,
  request,
}, testInfo) => {
  const backgroundErrors = captureBackgroundErrors(page);
  const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-project-links-${unique}@example.com`,
    password: "password12345",
    handle: `pw-project-links-${unique}`,
    organizationHandle: `project-links-e2e-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    projectBaseURL(),
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const source = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `source-${unique}`,
  });
  const target = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: "api-service-permission-target",
  });
  if (!source || !target) throw new Error("failed to create link projects");

  await page.goto("/home");
  await openProjectSettings(page, source.id);
  const section = page.getByTestId("settings-project-links");
  // Named from the reader's side: the settings page's project reads the targets.
  await expect(section).toContainText(`Projects ${source.slug} can read`, { timeout: 20_000 });
  await expect(section).toContainText(
    `Agents in ${source.slug} can read these projects' global memory (read-only).`,
  );
  await expect(section.getByTestId("settings-project-link-add")).toHaveText("Add readable project");

  await section.getByTestId("settings-project-link-add").click();
  await page.getByTestId("settings-project-link-target").click();
  await page.getByRole("option", { name: target.slug }).click();
  await expect(page.getByTestId("settings-project-link-form")).toContainText(
    `Agents in ${source.slug} will be able to read ${target.slug}'s global memory.`,
  );
  await page.getByTestId("settings-project-link-submit").click();
  await expect(page.getByText("Readable project added")).toBeVisible({ timeout: 20_000 });
  const tableMeasurements: { width: number; scrollWidth: number; clientWidth: number }[] = [];
  for (const width of [390, 640, 700, 768, 800, 820]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/home");
    if (width < 768) {
      await page.getByRole("button", { name: "Open navigation" }).click();
      await hoverProjectRow(page, source.id);
      await page.getByTestId(`sidebar-project-settings-${source.id}`).first().click();
      await expect(page.getByTestId("settings-project-links")).toBeVisible();
    } else {
      await openProjectSettings(page, source.id);
    }
    const rowAtWidth = page
      .locator('[data-testid="settings-project-link-row"]:visible')
      .filter({ hasText: target.slug });
    await expect(rowAtWidth).toContainText("Global context · read-only", { timeout: 20_000 });
    const targetName = rowAtWidth.getByTestId("settings-project-link-target-name");
    await expect(targetName).toHaveText(target.slug);
    expect(await targetName.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    const targetBox = await targetName.boundingBox();
    expect(targetBox).not.toBeNull();
    expect(targetBox?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((targetBox?.x ?? width + 1) + (targetBox?.width ?? 0)).toBeLessThanOrEqual(width);
    if (width >= 768) {
      await expect(targetName).toHaveCSS("white-space", "normal");
      expect(
        await targetName.evaluate((element) => element.classList.contains("whitespace-nowrap")),
      ).toBe(false);
      const tableContainer = page
        .getByTestId("settings-project-links-table")
        .locator("xpath=parent::*[@data-slot='table-container']");
      const dimensions = await tableContainer.evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      tableMeasurements.push({ width, ...dimensions });
      expect(dimensions.scrollWidth).toBe(dimensions.clientWidth);
      if (width === 768) {
        const removeBox = await rowAtWidth
          .getByTestId("settings-project-link-remove")
          .boundingBox();
        expect(removeBox).not.toBeNull();
        expect(removeBox?.x ?? -1).toBeGreaterThanOrEqual(0);
        expect((removeBox?.x ?? width + 1) + (removeBox?.width ?? 0)).toBeLessThanOrEqual(width);
      }
    }
  }
  await testInfo.attach("project-link-table-measurements", {
    body: JSON.stringify(tableMeasurements),
    contentType: "application/json",
  });

  const row = page
    .locator('[data-testid="settings-project-link-row"]:visible')
    .filter({ hasText: target.slug });
  await row.getByTestId("settings-project-link-remove").click();
  await expect(page.getByText("Readable project removed")).toBeVisible({ timeout: 20_000 });
  await expect(row).toBeHidden({ timeout: 20_000 });
  await backgroundErrors.expectNone();
  backgroundErrors.dispose();
});

test("task chat opens linked-project tool calls in their own project", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const backgroundErrors = captureBackgroundErrors(page);
  const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-linked-rows-${unique}@example.com`,
    password: "password12345",
    handle: `pw-linked-rows-${unique}`,
    organizationHandle: `linked-rows-e2e-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    projectBaseURL(),
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );

  // Two projects whose task, wireframe and memory numbers collide, so a row
  // scoped to the wrong one opens a real, wrong entity instead of nothing.
  const seedProject = async (side: "host" | "target") => {
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `linked-rows-${side}-${unique}`,
    });
    if (!project) throw new Error(`${side} project missing`);
    const task = await client.task.create.mutate({
      projectId: project.id,
      slug: `linked-rows-${side}-${unique.slice(0, 8)}`,
      title: `The ${side} task`,
      content: `Fixture task in the ${side} project`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: task.id,
      preset: "executing",
    });
    const wireframe = await client.wireframe.create.mutate({
      projectId: project.id,
      sourceTaskId: task.id,
      document: {
        version: 1,
        title: `The ${side} wireframe`,
        rootId: "form",
        elements: [
          {
            id: "form",
            type: "container",
            name: `The ${side} wireframe`,
            parent: null,
            x: 0,
            y: 0,
            w: 320,
            h: 200,
          },
        ],
      },
      commandId: crypto.randomUUID(),
      rationale: `The ${side} wireframe fixture`,
    });
    // A repository-less project seeds no memory kinds.
    const kind = await client.memory.createKind.mutate({
      projectId: project.id,
      name: "note",
      description: `Notes in the ${side} project`,
    });
    if (!kind) throw new Error(`${side} memory kind missing`);
    const memory = await client.memory.create.mutate({
      projectId: project.id,
      kindId: kind.id,
      description: `The ${side} memory`,
      content: `Body of the ${side} memory`,
    });
    return { project, task, wireframe, memorySeq: memory.seq };
  };
  const host = await seedProject("host");
  const target = await seedProject("target");
  expect(target.task.number).toBe(host.task.number);
  expect(target.memorySeq).toBe(host.memorySeq);
  await client.project.addLink.mutate({
    projectId: host.project.id,
    targetProjectId: target.project.id,
  });

  const role = await client.role.create.mutate({
    projectId: host.project.id,
    name: "linked-reader",
    description: "Reads linked projects",
    systemPrompt: "Read the linked project",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("role missing");
  const { agentId } = await client.e2e.injectAgent.mutate({
    projectId: host.project.id,
    taskId: host.task.id,
    roleId: role.id,
    wireName: "coordinator",
    state: "idle",
  });
  const targetTaskRef = `unc://${target.project.slug}/task/${String(target.task.number)}`;
  const inject = (payload: Parameters<typeof client.e2e.injectMcpToolCall.mutate>[0]["payload"]) =>
    client.e2e.injectMcpToolCall.mutate({
      projectId: host.project.id,
      taskId: host.task.id,
      agentId,
      payload,
    });
  await inject({
    type: "McpToolCall",
    tool: "read",
    args: JSON.stringify({ ref: target.wireframe.ref }),
    entityRef: {
      kind: "wireframe",
      wireframeSeq: Number(/wireframe\/(\d+)/.exec(target.wireframe.ref)?.[1]),
      sourceRef: target.wireframe.ref,
      projectId: target.project.id,
    },
    targetProjectId: target.project.id,
  });
  await inject({
    type: "McpToolCall",
    tool: "get_memory",
    args: JSON.stringify({ id: target.memorySeq, project: target.project.slug }),
    entityRef: { kind: "memory", memoryId: target.memorySeq, projectId: target.project.id },
  });
  await inject({
    type: "McpToolCall",
    tool: "update_child",
    args: JSON.stringify({ task_id: targetTaskRef, title: "Retitled linked child" }),
    entityRef: { kind: "task", taskDbId: target.task.id, projectId: target.project.id },
    targetProjectId: target.project.id,
  });
  await inject({
    type: "McpToolCall",
    tool: "memory_search",
    args: JSON.stringify({ query: "memory" }),
    resultSeqs: [target.memorySeq, host.memorySeq],
    resultHits: [
      {
        projectId: target.project.id,
        seq: target.memorySeq,
        description: "The target memory",
        staged: false,
      },
      {
        projectId: host.project.id,
        seq: host.memorySeq,
        description: "The host memory",
        staged: false,
      },
    ],
  });

  await client.user.updateUiPrefs.mutate({ chatVerbose: true });
  await gotoResolved(page, `${projectBaseURL()}/api/go/task/${host.task.id}`);
  await page
    .getByText(/^\d+ events$/)
    .first()
    .click();
  const drawer = page.getByRole("dialog");
  const closeDrawers = async () => {
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  };

  await page.getByRole("button").filter({ hasText: "wireframe/" }).first().click();
  await expect(page.getByTestId("wireframe-drawer")).toContainText("The target wireframe fixture");
  await closeDrawers();

  const memoryRow = page.getByRole("button").filter({ hasText: "get_memory" });
  await expect(memoryRow).toContainText("The target memory");
  await memoryRow.click();
  await expect(drawer).toContainText("Body of the target memory");
  await expect(drawer).not.toContainText("Body of the host memory");
  await closeDrawers();

  await page.getByRole("button").filter({ hasText: "Retitled linked child" }).click();
  await expect(drawer).toContainText("The target task");
  await closeDrawers();

  await page.getByRole("button").filter({ hasText: "memory_search" }).click();
  const hits = page.getByTestId("memory-search-recorded-hit");
  await expect(hits).toHaveCount(2);
  await expect(hits.first()).toContainText(`${target.project.slug}#${String(target.memorySeq)}`);
  await hits.first().click();
  await expect(drawer.last()).toContainText("Body of the target memory");
  // The hit's drawer stacks over the search; closing it returns to the list.
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(1);
  await hits.last().click();
  await expect(drawer.last()).toContainText("Body of the host memory");

  await backgroundErrors.expectNone();
});
