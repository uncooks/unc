import { expect, test } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openQuickCreate } from "./helpers/sidebar";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { gotoResolved } from "./helpers/nav";

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

function suffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

const UI_TIMEOUT = 20_000;

interface CreateQuickRequest {
  0?: { json?: { brief?: string; documentRefs?: string[] } };
}

test.describe("document mention picker", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";
  let documentProjectId = "";
  let documentId = "";
  let documentTitle = "";
  let documentRef = "";
  let documentRevisionId = "";
  let briefTaskId = "";
  let goTaskId = "";
  let fakeRuntime: FakeRuntime | undefined;

  test.afterAll(async () => fakeRuntime?.close());

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${suffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-document-mentions-${unique}@example.com`,
      password: "password12345",
      handle: `pwdocumentmentions-${unique}`,
      organizationHandle: `document-mentions-${unique}`,
    });
  });

  test("setup: same-account projects, workflow, and a library document", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );

    const unique = suffix();
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `picker-host-${unique}`,
    });
    const documentProject = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `picker-source-${unique}`,
    });
    if (!project || !documentProject) throw new Error("Failed to create picker projects");
    projectId = project.id;
    documentProjectId = documentProject.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Picker-Coordinator",
      description: "Document picker coordinator",
      systemPrompt: "Coordinate picker tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create picker role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Picker-Workflow",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create picker workflow");
    workflowId = workflow.id;

    await client.document.createKind.mutate({
      projectId: documentProjectId,
      name: "picker-guide",
      description: "Cross-project picker fixture",
    });
    documentTitle = `PickerHandbook${unique}`;
    const document = await client.document.create.mutate({
      projectId: documentProjectId,
      placement: "library",
      title: documentTitle,
      kind: "picker-guide",
      body: "# Picker handbook\n\nExact revision one.",
      rationale: "Create the cross-project picker fixture.",
    });
    documentId = document.id;
    documentRevisionId = document.revisionId;
    documentRef = `unc://${documentProject.slug}/document/${String(document.seq)}`;

    const briefTask = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Brief editor attachment fixture",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    const goTask = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `picker-go-${unique}`,
      title: "Go attachment fixture",
      content: "Content before Go.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    briefTaskId = briefTask.id;
    goTaskId = goTask.id;
    fakeRuntime = await connectFakeRuntime(client, baseURL(), {
      name: `picker-runtime-${unique}`,
      ackCommands: true,
    });
  });

  test("quick-create keyboard selection sends the canonical ref and persists its cross-project revision", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/");
    await openQuickCreate(page, projectId);

    const requestBodies: CreateQuickRequest[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.createQuick")) {
        requestBodies.push(request.postDataJSON() as CreateQuickRequest);
      }
    });

    const editor = page.locator('[contenteditable="true"]').last();
    await editor.click();
    await editor.pressSequentially(`#${documentTitle}`, { delay: 5 });
    const popover = page.getByTestId("mention-popover");
    const row = page.getByTestId(`mention-document-${documentRef}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row).toHaveAttribute("data-mention-index", "0");
    await expect(popover.getByText("References", { exact: true })).toBeVisible();
    await expect(popover.getByText("Uploads", { exact: true })).toHaveCount(0);
    await expect(popover.getByText("Roles", { exact: true })).toHaveCount(0);
    await expect(popover.getByText("Files", { exact: true })).toHaveCount(0);

    await page.keyboard.press("Enter");
    const link = editor.locator(`a[href="${documentRef}"]`);
    await expect(link).toHaveCount(1);

    await editor.press("End");
    await page.keyboard.insertText(` pasted ${documentRef}`);
    await expect(editor).toContainText(`pasted ${documentRef}`);
    // The bare canonical ref renders as a pill. That pill must not turn into a
    // second picker selection.

    await page.getByRole("button", { name: "Create & open" }).click();
    await expect(page).toHaveURL(/\/\d+$/, { timeout: UI_TIMEOUT });
    expect(requestBodies).toHaveLength(1);
    const createBody = requestBodies[0];
    if (createBody === undefined) throw new Error("createQuick request body is missing");
    expect(createBody[0]?.json?.documentRefs).toEqual([documentRef]);
    const serializedBrief = createBody[0]?.json?.brief;
    if (typeof serializedBrief !== "string") throw new Error("createQuick brief is not a string");
    expect(serializedBrief).toContain(`pasted ${documentRef}`);
    expect(serializedBrief.split(documentRef)).toHaveLength(3);

    const taskNumber = Number(new URL(page.url()).pathname.split("/").at(-1));
    const tasks = await client.task.list.query({ projectId });
    const created = tasks.find((task) => task.number === taskNumber);
    if (!created) throw new Error("Quick-created task is missing from task.list");
    expect(
      (await client.task.documentsSlice.query({ projectId, taskId: created.id })).attachments,
    ).toEqual([
      expect.objectContaining({
        documentId,
        documentProjectId,
        consumedRevisionId: documentRevisionId,
        documentRef,
      }),
    ]);
  });

  test("the manager composer lists documents and stages a pill attachment until send", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const manager = await client.task.createManager.mutate({
      brief: "Coordinate the project",
      projectId,
      commandId: crypto.randomUUID(),
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: manager.taskId,
      preset: "executing",
    });
    const project = await client.project.get.query({ id: projectId });
    if (!project.managerRoleId) throw new Error("Manager role missing");
    if (!fakeRuntime) throw new Error("fake runtime missing");
    const runtime = fakeRuntime;
    const incarnation = crypto.randomUUID();
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: manager.taskId,
      roleId: project.managerRoleId,
      wireName: "coordinator",
      state: "idle",
      runtimeId: runtime.runtimeId,
      pid: 6363,
      turnIncarnationId: incarnation,
      seedLifecycle: true,
    });
    runtime.rememberAgentIdentity(String(agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      turnEpoch: 0,
    });
    await gotoResolved(page, `${baseURL()}/api/go/task/${manager.taskId}`);

    const editor = page.locator('[contenteditable="true"]').last();
    await expect(editor).toBeVisible({ timeout: UI_TIMEOUT });
    await editor.click();
    await editor.pressSequentially(`#${documentTitle}`, { delay: 5 });
    const popover = page.getByTestId("mention-popover");
    const row = page.getByTestId(`mention-document-${documentRef}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(popover.getByText("References", { exact: true })).toBeVisible();
    // Task chat stages picker selections; persistence belongs to sending.
    await expect(row.getByRole("img", { name: "Attached" })).toHaveCount(0);
    await expect(row.locator("span.ml-auto")).toHaveCount(1);
    expect(
      (await client.task.documentsSlice.query({ projectId, taskId: manager.taskId })).attachments,
    ).toEqual([]);

    await page.keyboard.press("Enter");
    const pill = editor.locator(`a.md-ref[href="${documentRef}"]`);
    await expect(pill).toHaveCount(1);
    await expect(pill).toHaveAttribute("data-ref-kind", "document");
    await expect(pill.locator(".md-ref-label")).toHaveText(documentTitle);
    await expect(editor).not.toContainText(`#${documentTitle}`);
    await expect(popover).toBeHidden();
    expect(
      (await client.task.documentsSlice.query({ projectId, taskId: manager.taskId })).attachments,
    ).toEqual([]);
    await page.getByTestId("task-chat-send").click();
    await expect
      .poll(
        async () =>
          (await client.task.documentsSlice.query({ projectId, taskId: manager.taskId }))
            .attachments,
      )
      .toEqual([
        expect.objectContaining({
          documentId,
          consumedRevisionId: documentRevisionId,
          documentRef,
        }),
      ]);
  });

  test("setup editors flush selected refs on brief blur and Go", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const pickDocument = async (taskId: string) => {
      await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
      const editor = page.locator('[contenteditable="true"]').last();
      await expect(editor).toBeVisible({ timeout: UI_TIMEOUT });
      // A native contenteditable can appear before Milkdown's client effects
      // attach. Wait for the mention provider on this editor before sending the
      // query, or a hydration-time editor replacement can receive the click
      // and discard the following keystrokes.
      await expect(page.getByTestId("mention-popover")).toHaveAttribute(
        "data-provider-ready",
        "true",
        { timeout: UI_TIMEOUT },
      );
      await editor.click();
      await editor.press("End");
      await editor.pressSequentially(` #${documentTitle}`, { delay: 5 });
      const row = page.getByTestId(`mention-document-${documentRef}`);
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
      await row.click();
      await expect(editor.locator(`a[href="${documentRef}"]`)).toHaveCount(1);
    };
    const expectAttached = async (taskId: string) => {
      await expect
        .poll(
          async () => (await client.task.documentsSlice.query({ projectId, taskId })).attachments,
          {
            timeout: UI_TIMEOUT,
          },
        )
        .toEqual([
          expect.objectContaining({
            documentId,
            consumedRevisionId: documentRevisionId,
          }),
        ]);
    };

    await pickDocument(briefTaskId);
    await page.getByText("Behavior", { exact: true }).click();
    await expectAttached(briefTaskId);

    await pickDocument(goTaskId);
    await page.getByTestId("task-setup-primary").click();
    await expectAttached(goTaskId);
  });
});
