import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { createE2eMcpClient } from "./helpers/mcp";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { openDiagramDialog, selectDiagramLabel } from "./helpers/plan-region-comment";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";

const UI_TIMEOUT = 20_000;

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

function suffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

type DocumentDiffInput = inferRouterInputs<AppRouter>["document"]["diff"];

/** Inputs of every `document.diff` query a (possibly batched) tRPC GET carries. */
function documentDiffInputs(url: string): DocumentDiffInput[] {
  const parsed = new URL(url);
  if (!parsed.pathname.includes("/api/trpc/")) return [];
  const procedures = decodeURIComponent(parsed.pathname.split("/").pop() ?? "").split(",");
  const raw = parsed.searchParams.get("input");
  if (!raw) return [];
  const inputs = JSON.parse(raw) as Partial<Record<string, { json?: DocumentDiffInput }>>;
  return procedures.flatMap((name, index) => {
    const input = inputs[String(index)]?.json;
    return name === "document.diff" && input ? [input] : [];
  });
}

/**
 * The drawer's identity is asserted where it leaves the browser: the exact
 * `document.diff` input of a FIRST open. A reopen can be served from the
 * fresh query cache, so it never waits on a request.
 */
function documentDiffRequest(page: Page, matches: (input: DocumentDiffInput) => boolean) {
  return page
    .waitForRequest((request) => documentDiffInputs(request.url()).some(matches), {
      timeout: UI_TIMEOUT,
    })
    .then((request) => documentDiffInputs(request.url()).find(matches));
}

/** The target's refs, whichever kind it is. */
function targetOf(input: DocumentDiffInput): {
  kind: string;
  proposalRef?: string;
  toRef?: string;
} {
  return input.target;
}

/** The copy control on a drawer header's ref line; `data-copy-ref` is the ref it writes. */
function headerRef(drawer: Locator): Locator {
  return drawer
    .locator('[data-slot="ref-header"]')
    .getByRole("button", { name: "Copy ref", exact: true });
}

async function revealTaskDescription(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Expand description" }).click();
}

async function expectLateTrayUploadDiscarded(
  page: Page,
  drawer: Locator,
  reopen: () => Promise<void>,
  beforeClose?: () => Promise<void>,
): Promise<void> {
  const field = drawer.getByRole("textbox", { name: "General comment", exact: true });
  let release: () => void = () => undefined;
  let start: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const upload = async (route: Route) => {
    start();
    await held;
    await route.continue();
  };
  await page.route("**/api/upload", upload);
  try {
    await field.fill("Discard this document feedback.");
    await field.evaluate((element) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["discard"], "discard-document.txt", { type: "text/plain" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await started;
    await beforeClose?.();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await reopen();
    await expect(field).toBeVisible({ timeout: UI_TIMEOUT });
    const removed = page.waitForResponse(
      (response) => response.ok() && response.url().includes("upload.delete"),
      { timeout: UI_TIMEOUT },
    );
    release();
    await removed;
    await expect(field).not.toContainText("Discard this document feedback.");
    await expect(field).not.toContainText("discard-document.txt");
  } finally {
    release();
    await page.unroute("**/api/upload", upload);
  }
}

test.describe("document attachments and review drawers", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let projectSlug = "";
  let roleId = "";
  let workflowId = "";
  let attachmentTaskId = "";
  let attachmentTaskTitle = "";
  let hostTaskId = "";
  let exactDocument: Awaited<ReturnType<typeof client.document.create.mutate>>;
  let revokedDocument: Awaited<ReturnType<typeof client.document.create.mutate>>;
  let proposalDocument: Awaited<ReturnType<typeof client.document.create.mutate>>;
  let proposalTaskId = "";
  let proposalTaskNumber = 0;
  let coordinatorAgentId = 0;
  let proposalRef = "";
  let proposalAttemptRef = "";
  // submit_result refuses a coordinator whose runtime is disconnected, so the
  // coordinators that submit over MCP run on this connected fake runtime.
  let fakeRuntime: FakeRuntime | undefined;

  test.afterAll(async () => {
    await fakeRuntime?.close();
  });

  test("setup: tasks, exact attachments, and a Result awaiting changes", async ({
    page,
    request,
  }) => {
    const unique = suffix();
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-document-review-${unique}@example.com`,
      password: "password12345",
      handle: `pwdocumentreview-${unique}`,
      organizationHandle: `document-review-${unique}`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookieHeader = (await page.context().cookies())
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    client = createTrpcClient(baseURL(), cookieHeader);
    fakeRuntime = await connectFakeRuntime(client, baseURL(), { ackCommands: true });

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `document-review-${unique}`,
    });
    if (!project) throw new Error("Failed to create document review project");
    projectId = project.id;
    projectSlug = project.slug;
    const role = await client.role.create.mutate({
      projectId,
      name: "Document-Coordinator",
      description: "Coordinates document review fixtures",
      systemPrompt: "Coordinate document review",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create document review role");
    roleId = role.id;
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Document-Workflow",
      coordinatorRoleId: roleId,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create document review workflow");
    workflowId = workflow.id;

    exactDocument = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Consumed handbook",
      kind: "general",
      body: "# Consumed revision\n\nThe task read this exact body.",
      rationale: "Create the consumed-revision fixture.",
    });
    revokedDocument = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Revoked handbook",
      kind: "general",
      body: "# Revoked revision\n\nThis content must not fall forward.",
      rationale: "Create the revoked-revision fixture.",
    });
    proposalDocument = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Release handbook",
      kind: "general",
      body: "# Release\n\nOriginal instructions.",
      rationale: "Create the proposal base.",
    });

    attachmentTaskTitle = "Task with frozen document inputs";
    const attachmentTask = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `att-${unique}`,
      title: attachmentTaskTitle,
      content: "Read the attached handbooks.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    attachmentTaskId = attachmentTask.id;
    for (const document of [exactDocument, revokedDocument]) {
      await client.document.attach.mutate({
        projectId,
        documentId: document.id,
        taskId: attachmentTaskId,
        revisionId: document.revisionId,
        role: document.id === exactDocument.id ? "dependency" : "reference",
        agentAccess: "read",
      });
    }
    await client.document.update.mutate({
      projectId,
      documentId: exactDocument.id,
      version: exactDocument.version,
      title: "Consumed handbook",
      kind: "general",
      body: "# Live revision\n\nThe library advanced after the task consumed it.",
      rationale: "Advance the live document beyond the consumed revision.",
    });
    const host = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `host-${unique}`,
      title: "Host for the task drawer",
      content: `Open [the attachment task](unc://${projectSlug}/task/${String(attachmentTask.number)}).`,
      deliverable: "answer",
      requirePlanApproval: false,
    });
    hostTaskId = host.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: hostTaskId,
      preset: "executing",
    });

    const proposalTask = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `proposal-${unique}`,
      title: "Review a document proposal",
      content: "Submit a document proposal for member review.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    proposalTaskId = proposalTask.id;
    proposalTaskNumber = proposalTask.number;
    await client.document.attach.mutate({
      projectId,
      documentId: proposalDocument.id,
      taskId: proposalTaskId,
      revisionId: proposalDocument.revisionId,
      role: "dependency",
      agentAccess: "edit",
    });
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: proposalTaskId,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime.runtimeId,
    });
    coordinatorAgentId = coordinator.agentId;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: proposalTaskId,
      preset: "executing",
    });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: proposalTaskId,
      coordinatorAgentId,
      commandId: `initial-result-${unique}`,
      summary: "The first attempt needs the document change attached.",
    });
  });

  test("task drawer opens consumed revisions and a failed exact read never falls forward", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${hostTaskId}`);
    await revealTaskDescription(page);
    await page.getByRole("link", { name: "the attachment task", exact: true }).click();

    const taskDrawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: attachmentTaskTitle });
    await expect(taskDrawer).toBeVisible({ timeout: UI_TIMEOUT });
    const attachments = taskDrawer.getByTestId("task-attached-documents");
    await expect(attachments).toContainText(
      "Each link opens the exact revision this task consumed",
    );
    await attachments.getByRole("button", { name: /Consumed handbook/ }).click();

    const documentDrawer = page.getByTestId("document-drawer");
    await expect(documentDrawer.getByTestId("document-revision-view")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // The library moved on after the task read it, so this one is not the head.
    await expect(documentDrawer.getByText("Historical revision", { exact: true })).toBeVisible();
    await expect(documentDrawer).toContainText("The task read this exact body.");
    await expect(documentDrawer).not.toContainText(
      "The library advanced after the task consumed it.",
    );
    await page.keyboard.press("Escape");
    await expect(documentDrawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(taskDrawer).toBeVisible();

    // Revoking publishes a task entity change that drops the row from the
    // live documents slice, so the click must land before the revoke. The
    // route holds the exact read until the grant is gone, then fails it.
    let signalRequestStarted = (): void => undefined;
    const requestStarted = new Promise<void>((resolve) => {
      signalRequestStarted = resolve;
    });
    let releaseRequest = (): void => undefined;
    const requestReleased = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    const trpcRoute = "**/api/trpc/**";
    const failExactRead = async (route: Route): Promise<void> => {
      if (!route.request().url().includes("document.revision")) {
        await route.fallback();
        return;
      }
      signalRequestStarted();
      await requestReleased;
      await route.abort("connectionfailed");
    };
    await page.route(trpcRoute, failExactRead);
    try {
      await attachments.getByRole("button", { name: /Revoked handbook/ }).click();
      await requestStarted;
      await client.document.revoke.mutate({
        projectId,
        documentId: revokedDocument.id,
        taskId: attachmentTaskId,
      });
      releaseRequest();
      await expect(documentDrawer).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(documentDrawer.getByTestId("unc-ref-error")).toBeVisible({
        timeout: 30_000,
      });
      await expect(documentDrawer).not.toContainText("This content must not fall forward.");
    } finally {
      releaseRequest();
      await page.unroute(trpcRoute, failExactRead);
    }

    // The document drawer is modal and hides the task drawer from role
    // queries, so close it before checking the revoked row left the list.
    await page.keyboard.press("Escape");
    await expect(documentDrawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(attachments.getByRole("button", { name: /Revoked handbook/ })).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect(attachments.getByRole("button", { name: /Consumed handbook/ })).toBeVisible();

    // Create & open from the attachment's drawer leaves for the new task and
    // dismisses the task drawer under it too, so the destination is usable.
    await attachments.getByRole("button", { name: /Consumed handbook/ }).click();
    await expect(documentDrawer.getByTestId("document-revision-view")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expectLateTrayUploadDiscarded(page, documentDrawer, async () => {
      await attachments.getByRole("button", { name: /Consumed handbook/ }).click();
    });
    await documentDrawer
      .getByRole("textbox", { name: "General comment", exact: true })
      .fill("Re-read the current handbook.");
    await documentDrawer.getByTestId("document-comments-create-task").click();
    // A dialog over a drawer portals to the body.
    const dialog = page.getByTestId("document-comments-task-dialog");
    await expect(dialog).toBeVisible();
    const before = page.url();
    await dialog.getByRole("button", { name: "Create & open" }).click();
    await expect.poll(() => page.url(), { timeout: UI_TIMEOUT }).not.toBe(before);
    await expect(page.locator('[data-slot="drawer-content"]')).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
  });

  test("pending proposal is the task sidebar document review target", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${proposalTaskId}`);

    // Turn the initial required Result into a repair attempt. This keeps the
    // task's required-Result policy while giving the coordinator a second try.
    await page.getByRole("button", { name: "Open Result review" }).click();
    const resultPanel = page.getByTestId("result-panel");
    await resultPanel.getByLabel("Requested changes").fill("Attach the handbook proposal.");
    await resultPanel.getByTestId("result-request-changes-submit").click();
    // A request that lands closes the drawer; the attempt's standing is the
    // server's.
    await expect(page.getByRole("dialog", { name: "Result" })).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect
      .poll(
        async () =>
          (
            await client.task.resultSlice.query({ projectId, taskId: proposalTaskId })
          ).currentResult?.attempts.at(-1)?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("changes_requested");

    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(proposalTaskNumber)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const proposal = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: `unc://${projectSlug}/document/${String(proposalDocument.seq)}-1`,
      title: "Release handbook, reviewed",
      body: "# Release\n\nReviewed instructions for the next launch.",
      rationale: "Address the member's Result feedback.",
    });
    proposalRef = proposal.result_ref;
    expect(proposalRef).toContain("/proposal/");
    await mcp.callToolText("submit_result", {
      command_id: `proposal-result-${suffix()}`,
      summary: "The handbook proposal is ready for review.",
      include: [proposalRef],
    });
    const slice = await client.task.resultSlice.query({ projectId, taskId: proposalTaskId });
    const result = slice.currentResult;
    const attempt = result?.attempts.at(-1);
    if (!result || !attempt) throw new Error("Proposal Result attempt is missing");
    expect(attempt.number).toBe(2);
    proposalAttemptRef = attempt.ref;

    await page.reload();
    const sidebarRow = page.getByTestId(
      `sidebar-document-unc://${projectSlug}/document/${String(proposalDocument.seq)}`,
    );
    await expect(sidebarRow).toContainText("Release handbook, reviewed", { timeout: UI_TIMEOUT });
    await expect(sidebarRow.locator(".chip.min")).toHaveText("M");
    const diffRequest = documentDiffRequest(
      page,
      (input) => targetOf(input).proposalRef === proposalRef,
    );
    await sidebarRow.click();
    expect(await diffRequest).toMatchObject({
      target: { kind: "proposal_diff", proposalRef },
    });
    const diffDrawer = page.locator('[data-slot="drawer-content"]').filter({
      hasText: "Release handbook, reviewed",
    });
    // The header names the exact proposal under review, never the document.
    await expect(headerRef(diffDrawer)).toHaveAttribute("data-copy-ref", proposalRef, {
      timeout: UI_TIMEOUT,
    });
    await expect(diffDrawer.locator(".chip")).toHaveCount(0);
    await expect(diffDrawer).not.toContainText("Body");
  });

  test("Result proposal review keeps exact attempt context and retries state-neutral comments", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${proposalTaskId}`);
    // A rejected attempt leaves its own card in the transcript, so the card is
    // named by what it submitted rather than by position.
    await page
      .getByTestId("result-card")
      .filter({ hasText: "The handbook proposal is ready for review." })
      .getByRole("button", { name: "Open Result review" })
      .click();
    const resultPanel = page.getByTestId("result-panel");
    await expect(resultPanel).toContainText("The handbook proposal is ready for review.");
    const diffRequest = documentDiffRequest(
      page,
      (input) =>
        targetOf(input).proposalRef === proposalRef &&
        input.resultAttemptRef === proposalAttemptRef,
    );
    await resultPanel.getByTestId("result-item-document_proposal").click();
    expect(await diffRequest).toMatchObject({
      target: { kind: "proposal_diff", proposalRef },
      resultAttemptRef: proposalAttemptRef,
    });
    // Named, not filtered by text: the Result drawer underneath lists the same
    // document as an item row, so a text filter matches both drawers.
    const diffDrawer = page.getByRole("dialog", { name: "Release handbook, reviewed" });
    await expect(headerRef(diffDrawer)).toHaveAttribute("data-copy-ref", proposalRef, {
      timeout: UI_TIMEOUT,
    });
    await expect(diffDrawer).not.toContainText(proposalAttemptRef);
    await expect(diffDrawer).toContainText(
      "Review feedback only. The Result remains pending and is not rejected.",
    );

    // Line comments live on the expanded body diff; the title change reads
    // inline above it and takes no comment.
    await diffDrawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    const scalars = diffDrawer.getByTestId("document-diff-scalar-changes");
    await expect(scalars.locator("ins.doc-scalar-inserted")).toContainText("reviewed");
    await expect(diffDrawer.getByRole("button", { name: /^Comment on title/ })).toHaveCount(0);
    const proposalBody = diffDrawer.getByTestId("document-diff-field-body");
    // Only the new side takes comments: the old number is inert.
    await proposalBody.locator('[data-diff-side="old"][data-diff-line="1"]').first().click();
    await expect(diffDrawer.getByRole("textbox", { name: "What should change?" })).toHaveCount(0);
    await proposalBody.locator('[data-diff-side="new"][data-diff-line="1"]').first().click();
    const comment = diffDrawer.locator('[role="textbox"]:focus');
    await comment.fill("Keep the shorter title before accepting.");
    // Cmd/Ctrl+Enter saves and closes the comment.
    await comment.press("Control+Enter");
    await expect(diffDrawer.getByRole("textbox", { name: "What should change?" })).toHaveCount(0);
    await expect(diffDrawer.locator("[data-comment-rail-pin]")).toHaveCount(1);

    const general = diffDrawer.getByRole("textbox", { name: "General comment", exact: true });
    await general.fill("Keep this review separate from the Result verdict.");

    const requestBodies: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("document.submitDiffComments")) {
        requestBodies.push(request.postData() ?? "");
      }
    });
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("document.submitDiffComments")) {
        await route.abort("connectionfailed");
        return;
      }
      await route.fallback();
    });
    await diffDrawer.getByTestId("document-diff-comments-submit").click();
    await expect(page.locator("[data-sonner-toast]")).toContainText(
      "Couldn't complete the request. Please try again shortly.",
      {
        timeout: UI_TIMEOUT,
      },
    );
    await expect(general).toHaveText("Keep this review separate from the Result verdict.");
    await diffDrawer.locator("[data-comment-rail-pin]").click();
    await expect(diffDrawer.getByRole("textbox", { name: "What should change?" })).toHaveText(
      "Keep the shorter title before accepting.",
    );
    await diffDrawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(diffDrawer.getByRole("textbox", { name: "What should change?" })).toHaveCount(0);
    const afterFailure = await client.task.resultSlice.query({ projectId, taskId: proposalTaskId });
    expect(afterFailure.currentResult?.currentAttemptRef).toBe(proposalAttemptRef);
    expect(afterFailure.currentResult?.state).toBe("open");

    await page.unroute("**/api/trpc/**");
    await diffDrawer.getByTestId("document-diff-comments-submit").click();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Comments sent to the coordinator" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    // A batch that lands closes the diff drawer and leaves the Result drawer
    // under it.
    await expect(diffDrawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[1]).toBe(requestBodies[0]);
    expect(requestBodies[1]).toContain("Keep the shorter title before accepting.");
    expect(requestBodies[1]).toContain(
      '"feedback":"Keep this review separate from the Result verdict."',
    );
    const reviewed = page.getByTestId("transcript-user-act-document-commented").filter({
      hasText: "Keep this review separate from the Result verdict.",
    });
    await expect(reviewed).toContainText("Keep the shorter title before accepting.");
    await expect(resultPanel).toBeVisible();
    await resultPanel.getByRole("button", { name: "Accept", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await client.document.get.query({ projectId, documentId: proposalDocument.id })).version,
        { timeout: UI_TIMEOUT },
      )
      .toBe(2);
  });

  test("applied proposal becomes the task sidebar revision diff", async ({ page, browser }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${proposalTaskId}`);
    const sidebarRow = page.getByTestId(
      `sidebar-document-unc://${projectSlug}/document/${String(proposalDocument.seq)}`,
    );
    await expect(sidebarRow).toContainText("Release handbook, reviewed", { timeout: UI_TIMEOUT });
    await expect(sidebarRow.locator(".chip.min")).toHaveText("M");
    const documentRef = `unc://${projectSlug}/document/${String(proposalDocument.seq)}`;
    const diffRequest = documentDiffRequest(
      page,
      (input) =>
        targetOf(input).kind === "revision_diff" && targetOf(input).toRef === `${documentRef}-2`,
    );
    await sidebarRow.click();
    const input = await diffRequest;
    expect(input).toMatchObject({
      target: { kind: "revision_diff", fromRef: `${documentRef}-1`, toRef: `${documentRef}-2` },
    });
    // A task sidebar revision carries no Result context.
    expect(input).not.toHaveProperty("resultAttemptRef");
    const diffDrawer = page.locator('[data-slot="drawer-content"]').filter({
      hasText: "Release handbook, reviewed",
    });
    // Collapsed on New, the header names the revision the change went to.
    const copyRef = headerRef(diffDrawer);
    await expect(copyRef).toHaveAttribute("data-copy-ref", `${documentRef}-2`, {
      timeout: UI_TIMEOUT,
    });
    await expect(diffDrawer).not.toContainText(`${documentRef}-1`);
    await expect(diffDrawer).not.toContainText(proposalAttemptRef);
    // The copy button writes that exact ref.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await copyRef.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: UI_TIMEOUT })
      .toBe(`${documentRef}-2`);

    // Touch: the first tap copies; the ref tooltip is mouse-only.
    const touch = await browser.newContext({
      baseURL: baseURL(),
      hasTouch: true,
      viewport: { width: 1280, height: 900 },
    });
    await touch.grantPermissions(["clipboard-read", "clipboard-write"]);
    const touchPage = await touch.newPage();
    try {
      await loginViaApi(touchPage, { email: seed.email, password: seed.password });
      await gotoResolved(touchPage, `${baseURL()}/api/go/task/${proposalTaskId}`);
      expect(
        await touchPage.evaluate(
          () => window.matchMedia("(hover: none) and (pointer: coarse)").matches,
        ),
      ).toBe(true);
      await touchPage.getByTestId(`sidebar-document-${documentRef}`).tap({ timeout: UI_TIMEOUT });
      const touchCopy = headerRef(touchPage.locator('[data-slot="drawer-content"]'));
      await expect(touchCopy).toBeVisible({ timeout: UI_TIMEOUT });
      await touchPage.evaluate(() => navigator.clipboard.writeText("stale clipboard"));
      await touchCopy.tap();
      await expect
        .poll(() => touchPage.evaluate(() => navigator.clipboard.readText()), {
          timeout: UI_TIMEOUT,
        })
        .toBe(`${documentRef}-2`);
    } finally {
      await touch.close();
    }
  });

  test("Result revision item opens the diff from its frozen base and takes comments", async ({
    page,
  }, testInfo) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const unique = suffix();
    const created = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Change notice runbook",
      kind: "general",
      body: "# Runbook\n\nStep one: page the on-call.",
      rationale: "Create the revision item base.",
    });
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `revision-item-${unique}`,
      title: "Post a change notice",
      content: "Update the runbook and include the revision in the Result.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await client.document.attach.mutate({
      projectId,
      documentId: created.id,
      taskId: task.id,
      revisionId: created.revisionId,
      role: "dependency",
      agentAccess: "read",
    });
    const v2 = await client.document.update.mutate({
      projectId,
      documentId: created.id,
      version: created.version,
      title: "Change notice runbook",
      kind: "general",
      body: "# Runbook\n\nStep one: page the on-call.\n\nStep two: open an incident.",
      rationale: "Add the incident step.",
    });
    await client.document.update.mutate({
      projectId,
      documentId: created.id,
      version: v2.version,
      title: "Change notice runbook, revised",
      kind: "general",
      body: "# Runbook\n\nStep one: page the incident commander.\n\nStep two: open an incident.",
      rationale: "Route pages to the incident commander.",
    });
    const v3 = await client.document.get.query({ projectId, documentId: created.id });
    expect(v3.version).toBe(3);
    // The task reads v3, so its attachment consumes the revision it submits.
    // The attachment still remembers v1 as the revision it first consumed.
    await client.document.advance.mutate({
      projectId,
      documentId: created.id,
      taskId: task.id,
      revisionId: v3.revision.id,
      expectedConsumedRevisionId: created.revisionId,
    });

    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime?.runtimeId,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    // A required Result with changes requested keeps the revision attempt open
    // for review; an optional itemless policy would accept it on submit.
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: task.id,
      coordinatorAgentId: coordinator.agentId,
      commandId: `revision-item-initial-${unique}`,
      summary: "The first attempt needs the runbook revision attached.",
    });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await page.getByRole("button", { name: "Open Result review" }).click();
    const requestPanel = page.getByTestId("result-panel");
    await requestPanel.getByLabel("Requested changes").fill("Include the runbook revision.");
    await requestPanel.getByTestId("result-request-changes-submit").click();
    await expect(page.getByRole("dialog", { name: "Result" })).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect
      .poll(
        async () =>
          (
            await client.task.resultSlice.query({ projectId, taskId: task.id })
          ).currentResult?.attempts.at(-1)?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("changes_requested");
    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const baseRef = `unc://${projectSlug}/document/${String(created.seq)}-1`;
    const revisionRef = `unc://${projectSlug}/document/${String(created.seq)}-3`;
    await mcp.callToolText("submit_result", {
      command_id: `revision-item-result-${unique}`,
      summary: "The runbook now pages the incident commander.",
      include: [revisionRef],
    });
    const submitted = await client.task.resultSlice.query({ projectId, taskId: task.id });
    const attempt = submitted.currentResult?.attempts.at(-1);
    if (!attempt) throw new Error("Revision item Result attempt is missing");
    const item = attempt.items.find((candidate) => candidate.type === "document_revision");
    expect(item?.baseDocumentRevisionRef).toBe(baseRef);

    await page.reload();
    await page
      .getByTestId("result-card")
      .filter({ hasText: "The runbook now pages the incident commander." })
      .getByRole("button", { name: "Open Result review" })
      .click();
    const resultPanel = page.getByTestId("result-panel");
    // The card names attempt 2, so the drawer opens on it with the switcher.
    await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 2 of 2/, {
      timeout: UI_TIMEOUT,
    });
    const diffRequest = documentDiffRequest(
      page,
      (input) => targetOf(input).toRef === revisionRef && input.resultAttemptRef === attempt.ref,
    );
    await resultPanel.getByTestId("result-item-document_revision").click();
    expect(await diffRequest).toMatchObject({
      target: { kind: "revision_diff", fromRef: baseRef, toRef: revisionRef },
      resultAttemptRef: attempt.ref,
    });
    const diffDrawer = page.getByRole("dialog", { name: "Change notice runbook, revised" });
    // Collapsed on New, the header names the revision under review.
    await expect(headerRef(diffDrawer)).toHaveAttribute("data-copy-ref", revisionRef, {
      timeout: UI_TIMEOUT,
    });
    // Collapsed, the drawer opens on New: the revised document alone, and the
    // only collapsed body that takes comments.
    await expect(
      diffDrawer.getByRole("tablist", { name: "Content view" }).getByRole("tab"),
    ).toHaveText(["Old", "Changes", "New"]);
    await expect(diffDrawer.getByTestId("content-mode-new")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const newText = diffDrawer
      .getByTestId("document-diff-new-body")
      .locator("p")
      .filter({ hasText: "incident commander" })
      .first();
    await expect(newText).toBeVisible();
    await expect(diffDrawer.locator(".plan-diff-deleted")).toHaveCount(0);
    // Changes marks the edits up and Old is the frozen base; neither takes comments.
    await diffDrawer.getByTestId("content-mode-changes").click();
    await expect(
      diffDrawer.locator(".plan-diff-deleted").filter({ hasText: "on-call" }).first(),
    ).toBeVisible();
    await expect(diffDrawer.getByTestId("comment-bar")).toHaveCount(0);
    await diffDrawer.getByTestId("content-mode-old").click();
    // Old is titled as the base was.
    const oldDrawer = page.getByRole("dialog", { name: "Change notice runbook", exact: true });
    // ...and names the base revision.
    await expect(headerRef(oldDrawer)).toHaveAttribute("data-copy-ref", baseRef);
    await expect(oldDrawer.getByTestId("document-diff-old-body")).toContainText(
      "Step one: page the on-call.",
    );
    await expect(oldDrawer.getByTestId("comment-bar")).toHaveCount(0);
    await oldDrawer.getByTestId("content-mode-new").click();
    // Selecting text in New takes a comment on the new snapshot.
    await newText.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await diffDrawer.getByTestId("plan-selection-comment").click({ timeout: UI_TIMEOUT });
    const selectionComment = diffDrawer.getByRole("textbox", { name: "What should change?" });
    await expect(selectionComment).toBeFocused({ timeout: UI_TIMEOUT });
    await selectionComment.fill("Say who replaces the on-call.");
    await selectionComment.press("Escape");
    await expect(diffDrawer.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expect(diffDrawer.locator("[data-comment-rail-pin]")).toHaveCount(1);
    await diffDrawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(diffDrawer.locator(".diff-split")).toBeVisible();
    // The frozen base and attempt were asserted on the request; the header names neither.
    await expect(diffDrawer).not.toContainText(baseRef);
    await expect(diffDrawer).not.toContainText(attempt.ref);
    // v1 -> v3 in one diff: the v1 line is removed, and both later edits are in.
    await expect(diffDrawer).toContainText("Step one: page the on-call.");
    await expect(diffDrawer).toContainText("Step one: page the incident commander.");
    await expect(diffDrawer).toContainText("Step two: open an incident.");
    await expect(diffDrawer).toContainText(
      "Review feedback only. The Result remains pending and is not rejected.",
    );

    await expect(diffDrawer.getByRole("button", { name: /^Comment on title/ })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("revision-item-diff-desktop.png"),
      fullPage: true,
    });

    // Body navigation restores the expanded drawer and the anchored editor.
    const bodyDiff = diffDrawer.getByTestId("document-diff-field-body");
    await bodyDiff.locator('[data-diff-side="new"][data-diff-line="1"]').first().click();
    const bodyComment = bodyDiff
      .getByRole("textbox", { name: "What should change?" })
      .filter({ hasText: "Keep the escalation wording explicit." });
    const opened = diffDrawer.locator('[role="textbox"]:focus');
    await opened.fill("Keep the escalation wording explicit.");
    await opened.press("Control+Enter");
    await diffDrawer.getByRole("button", { name: "Collapse drawer", exact: true }).click();
    await expect(bodyDiff.locator(".diff-split")).toHaveCount(0);
    await diffDrawer.getByRole("button", { name: "2 comments", exact: true }).click();
    await page
      .locator("[data-comment-id]")
      .filter({ hasText: "Keep the escalation wording explicit." })
      .click();
    await expect(
      diffDrawer.getByRole("button", { name: "Collapse drawer", exact: true }),
    ).toBeVisible();
    await expect(bodyDiff.locator(".diff-split")).toBeVisible();
    await expect(bodyComment).toBeInViewport();
    await expect(bodyComment).toContainText("Keep the escalation wording explicit.");

    // A selection draft revealed from the expanded line diff returns to the
    // collapsed New body that holds it.
    await diffDrawer.getByRole("button", { name: "2 comments", exact: true }).click();
    await page
      .locator("[data-comment-id]")
      .filter({ hasText: "Say who replaces the on-call." })
      .click();
    await expect(
      diffDrawer.getByRole("button", { name: "Expand drawer", exact: true }),
    ).toBeVisible();
    await expect(diffDrawer.getByTestId("document-diff-new-body")).toBeVisible();
    // Its live range went with the body it was drawn on, so it opens as the
    // centred card.
    const revealed = page.getByRole("dialog", { name: "Comment", exact: true });
    await expect(revealed).toContainText("Say who replaces the on-call.");
    // Its shortcut saves and closes it, and focus goes back to the review root
    // so the next Cmd/Ctrl+Enter reaches it.
    const revealedEditor = revealed.getByRole("textbox", { name: "What should change?" });
    await revealedEditor.focus();
    await revealedEditor.press("Control+Enter");
    await expect(revealed).toHaveCount(0);
    await expect(diffDrawer.getByTestId("document-diff-review-root")).toBeFocused();
    await diffDrawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(bodyDiff.locator(".diff-split")).toBeVisible();

    // Reopen the saved comment and upload into it: Send and the root
    // Cmd/Ctrl+Enter wait until the pill lands.
    const sentBodies: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("document.submitDiffComments")) {
        sentBodies.push(request.postData() ?? "");
      }
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    const send = diffDrawer.getByTestId("document-diff-comments-submit");
    await expect(send).toBeEnabled();
    const reopened = bodyComment;
    await reopened.click();
    await expect(reopened).toHaveCount(1);
    await reopened.press("End");
    await reopened.pressSequentially(" Rotation chart ", { delay: 5 });
    await reopened.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["rotation"], "rotation.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(diffDrawer.getByTestId("prose-upload-pending")).toBeVisible();
    await expect(send).toBeDisabled();
    // Collapsing would unmount the editor still receiving the file.
    await diffDrawer.getByRole("button", { name: "Collapse drawer", exact: true }).click();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Wait for the upload to finish" }),
    ).toBeVisible();
    await expect(diffDrawer.locator(".diff-split")).toBeVisible();
    await expect(reopened).toHaveCount(1);
    const root = diffDrawer.getByTestId("document-diff-review-root");
    await root.focus();
    await page.keyboard.press("Control+Enter");
    await expect(reopened).toBeVisible();
    expect(sentBodies).toHaveLength(0);

    // No other body line opens while the upload lands:
    // either would unmount the reopened editor before it saves.
    const hint = page.locator("[data-sonner-toast]").filter({
      hasText: "Wait for the upload to finish",
    });
    await diffDrawer.locator(".diff-gutter").filter({ hasText: /\d/ }).last().click();
    await expect(hint).toBeVisible();
    await expect(reopened).toHaveCount(1);
    await expect(reopened).toContainText("Rotation chart");
    await expect(reopened).toBeFocused();
    await expect(send).toBeDisabled();

    release();
    await expect(reopened.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: UI_TIMEOUT,
    });
    await expect(send).toBeEnabled();
    await reopened.focus();
    await reopened.press("Control+Enter");
    await expect(reopened).toHaveCount(0);
    await page.unroute("**/api/upload");
    // While the batch sends, a line opened meanwhile gets a read-only card: the
    // accepted send closes the drawer, and an edit made now was not in it.
    let releaseSend: () => void = () => undefined;
    const heldSend = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    await page.route("**/document.submitDiffComments*", async (route) => {
      await heldSend;
      await route.continue();
    });
    await send.click();
    await expect.poll(() => sentBodies.length).toBe(1);
    await bodyDiff.locator('[data-diff-side="new"][data-diff-line="5"]').first().click();
    const late = bodyDiff
      .locator(".diff-widget-content")
      .getByRole("textbox", { name: "What should change?" });
    await expect(late).toHaveAttribute("contenteditable", "false");
    await expect(
      bodyDiff
        .locator(".diff-widget-content")
        .getByRole("button", { name: "Delete comment", exact: true }),
    ).toBeDisabled();
    releaseSend();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Comments sent to the coordinator" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await page.unroute("**/document.submitDiffComments*");
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toContain("Rotation chart");
    expect(sentBodies[0]).toContain("Keep the escalation wording explicit.");
    expect(sentBodies[0]).not.toContain('"field":"title"');
    // The selection comment carries its side, the line it sits on in the new
    // body, and its exact quote.
    const selectionSent = [
      ...(sentBodies[0] ?? "").matchAll(
        /\{"field":"body","side":"(\w+)",(?:"line":(\d+),)?"quote":"([^"]*)","body":"([^"]*)"\}/g,
      ),
    ].find((match) => match[4] === "Say who replaces the on-call.");
    expect(selectionSent?.[1]).toBe("after");
    expect(selectionSent?.[2]).toBe("3");
    expect(selectionSent?.[3]).toContain("incident commander");
    expect(sentBodies[0]?.match(/upload:\/\/[0-9a-f-]{36}/g)).toHaveLength(1);

    const afterComment = await client.task.resultSlice.query({ projectId, taskId: task.id });
    expect(afterComment.currentResult?.state).toBe("open");
    expect(afterComment.currentResult?.currentAttemptRef).toBe(attempt.ref);
    expect(afterComment.currentResult?.attempts.at(-1)?.state).toBe("submitted");

    // Clear and closing the drawer delete the uploads of selection comments never sent.
    const uploadCount = async () =>
      (await client.upload.list.query({ projectId, taskId: task.id })).length;
    const sentUploads = await uploadCount();
    const openCollapsedDiff = async () => {
      await resultPanel.getByTestId("result-item-document_revision").click();
      // The reopened diff can come from the fresh cache, so wait for its loaded content.
      await expect(headerRef(diffDrawer)).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(diffDrawer.getByTestId("document-diff-field-body")).toBeVisible();
      const collapse = diffDrawer.getByRole("button", { name: "Collapse drawer", exact: true });
      if (await collapse.isVisible()) await collapse.click();
      await expect(newText).toBeVisible();
    };
    const uploadIntoSelectionComment = async () => {
      await newText.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        document.getSelection()?.removeAllRanges();
        document.getSelection()?.addRange(range);
      });
      await diffDrawer.getByTestId("plan-selection-comment").click({ timeout: UI_TIMEOUT });
      const editor = diffDrawer.getByRole("textbox", { name: "What should change?" });
      await expect(editor).toBeFocused({ timeout: UI_TIMEOUT });
      await editor.pressSequentially("Draft chart ", { delay: 5 });
      await editor.evaluate((el) => {
        const data = new DataTransfer();
        data.items.add(new File(["draft"], "draft.txt", { type: "text/plain" }));
        el.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      });
      await expect(editor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
        timeout: UI_TIMEOUT,
      });
      await editor.press("Escape");
      await expect(diffDrawer.locator("[data-comment-rail-pin]")).toHaveCount(1);
      await expect.poll(uploadCount, { timeout: UI_TIMEOUT }).toBe(sentUploads + 1);
    };

    await openCollapsedDiff();
    // A real press on a mode or Expand control while a selection comment's
    // upload lands keeps that editor and leaves the drawer as it was.
    let releaseDraft: () => void = () => undefined;
    const draftHeld = new Promise<void>((resolve) => {
      releaseDraft = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await draftHeld;
      await route.continue();
    });
    await newText.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
    });
    await diffDrawer.getByTestId("plan-selection-comment").click({ timeout: UI_TIMEOUT });
    const heldEditor = diffDrawer.getByRole("textbox", { name: "What should change?" });
    await expect(heldEditor).toBeFocused({ timeout: UI_TIMEOUT });
    await heldEditor.pressSequentially("Held chart ", { delay: 5 });
    await heldEditor.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["held"], "held.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(diffDrawer.getByTestId("prose-upload-pending")).toBeVisible();
    for (const control of [
      diffDrawer.getByTestId("content-mode-changes"),
      diffDrawer.getByTestId("content-mode-old"),
      diffDrawer.getByRole("button", { name: "Expand drawer", exact: true }),
    ]) {
      await control.click();
      await expect(hint).toBeVisible();
      await expect(heldEditor).toHaveCount(1);
      await expect(heldEditor).toContainText("Held chart");
      await expect(diffDrawer.getByTestId("content-mode-new")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(diffDrawer.locator(".diff-split")).toHaveCount(0);
    }
    releaseDraft();
    await expect(heldEditor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: UI_TIMEOUT,
    });
    await page.unroute("**/api/upload");
    await heldEditor.press("Escape");
    await expect(diffDrawer.locator("[data-comment-rail-pin]")).toHaveCount(1);
    await expect.poll(uploadCount, { timeout: UI_TIMEOUT }).toBe(sentUploads + 1);
    await diffDrawer.getByRole("button", { name: "1 comment", exact: true }).click();
    await page.getByRole("button", { name: "Clear all comments" }).click();
    await expect(diffDrawer.locator("[data-comment-rail-pin]")).toHaveCount(0);
    await expect.poll(uploadCount, { timeout: UI_TIMEOUT }).toBe(sentUploads);

    await uploadIntoSelectionComment();
    // Clicking outside the drawer closes it.
    await page.mouse.click(100, 400);
    await expect(diffDrawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(uploadCount, { timeout: UI_TIMEOUT }).toBe(sentUploads);
    await openCollapsedDiff();
    await expectLateTrayUploadDiscarded(page, diffDrawer, openCollapsedDiff, async () => {
      const general = diffDrawer.getByRole("textbox", { name: "General comment", exact: true });
      const send = diffDrawer.getByTestId("document-diff-comments-submit");
      await diffDrawer.getByTestId("content-mode-old").click();
      await expect(oldDrawer.getByRole("textbox", { name: "General comment" })).toHaveCount(0);
      await oldDrawer.getByTestId("content-mode-new").click();
      await expect(general).toContainText("Discard this document feedback.");
      await expect(send).toBeDisabled();
    });
    await expect.poll(uploadCount, { timeout: UI_TIMEOUT }).toBe(sentUploads);
  });

  test("a transcript ref opens the review drawer only for a revision its task wrote", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const unique = suffix();
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `ref-rev-${unique}`,
      title: "Write the paging guide",
      content: "Write the paging guide.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime?.runtimeId,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const created = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Paging guide",
      kind: "general",
      body: "# Paging\n\nPage the on-call first.",
      rationale: "Start the paging guide.",
    });
    const written = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: created.result_ref,
      title: "Paging guide",
      kind: "general",
      body: "# Paging\n\nPage the incident commander first.\nThen open an incident.",
      rationale: "Route pages to the incident commander.",
    });
    // A Library revision no task wrote stays the read-only frozen revision.
    const library = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Escalation ladder",
      kind: "general",
      body: "# Ladder\n\nStep one.",
      rationale: "Seed a revision outside the task.",
    });
    await client.document.update.mutate({
      projectId,
      documentId: library.id,
      version: library.version,
      title: "Escalation ladder",
      kind: "general",
      body: "# Ladder\n\nStep one.\n\nStep two.",
      rationale: "Add a step.",
    });
    const unwritten = `unc://${projectSlug}/document/${String(library.seq)}-2`;
    await client.e2e.injectChatMessage.mutate({
      projectId,
      taskId: task.id,
      kind: "agent",
      agentId: coordinator.agentId,
      text: `Updated ${written.result_ref} and read ${unwritten}.`,
    });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);

    await page.locator(`a.md-ref[href="${written.result_ref}"]`).first().click();
    const review = page.getByRole("dialog", { name: "Paging guide" });
    await expect(review.getByTestId("content-mode-new")).toHaveAttribute("aria-selected", "true", {
      timeout: UI_TIMEOUT,
    });
    const body = review.getByTestId("document-diff-new-body").locator("p").first();
    await expect(body).toContainText("incident commander");
    // A soft break is a line break in New (static HTML) and in Changes (Milkdown).
    const breaksLine = (scope: Locator) =>
      scope.evaluate((root) => {
        const topOf = (needle: string) => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const at = node.textContent?.indexOf(needle) ?? -1;
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + needle.length);
            return range.getBoundingClientRect().top;
          }
          throw new Error(`"${needle}" is not rendered`);
        };
        return topOf("Then open") > topOf("first.");
      });
    expect(await breaksLine(body)).toBe(true);
    await review.getByTestId("content-mode-changes").click();
    const changes = review.getByTestId("document-diff-field-body");
    await expect(changes).toContainText("Then open an incident.");
    expect(await breaksLine(changes)).toBe(true);
    await review.getByTestId("content-mode-new").click();
    await expect(body).toContainText("incident commander");
    await body.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
    });
    await expect(review.getByTestId("plan-selection-comment")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await page.evaluate(() => {
      document.getSelection()?.removeAllRanges();
    });
    const general = review.getByRole("textbox", { name: "General comment", exact: true });
    const send = review.getByTestId("document-diff-comments-submit");
    await expect(send).toBeDisabled();
    await general.fill("Explain the escalation policy in the next revision.");
    // Switch immediately: the unmount must commit the live editor value.
    await review.getByTestId("content-mode-old").click();
    await expect(general).toHaveCount(0);
    await review.getByTestId("content-mode-new").click();
    await expect(general).toHaveText("Explain the escalation policy in the next revision.");
    await expect(send).toBeEnabled();
    const submitted = page.waitForRequest(
      (request) =>
        request.method() === "POST" && request.url().includes("document.submitDiffComments"),
    );
    await general.press("ControlOrMeta+Enter");
    const sent = await submitted;
    expect(sent.postData()).toContain('"comments":[]');
    expect(sent.postData()).toContain(
      '"feedback":"Explain the escalation policy in the next revision."',
    );
    await expect(review).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("transcript-user-act-document-commented")).toContainText(
      "Explain the escalation policy in the next revision.",
    );

    await page.locator(`a.md-ref[href="${unwritten}"]`).first().click();
    // The drawer is named by the document it holds.
    const frozen = page.getByRole("dialog", { name: "Escalation ladder" });
    await expect(frozen.getByTestId("document-revision-view")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(frozen.getByRole("heading", { name: "Escalation ladder" })).toBeVisible();
    await expect(frozen.getByTestId("content-mode-new")).toHaveCount(0);
    await expect(frozen.getByTestId("document-diff-new-body")).toHaveCount(0);
  });

  test("an expanded diagram's label comment joins the document review's list", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const unique = suffix();
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `diagram-rev-${unique}`,
      title: "Draw the paging flow",
      content: "Draw the paging flow.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime?.runtimeId,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    const created = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Paging flow",
      kind: "general",
      body: "# Paging flow\n\nTo be drawn.",
      rationale: "Start the paging flow.",
    });
    const written = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: created.result_ref,
      title: "Paging flow",
      kind: "general",
      body: "# Paging flow\n\n```mermaid\nflowchart LR\n  A[Alpha]\n  B[Beta]\n  A --> B\n```",
      rationale: "Draw the flow.",
    });
    await client.e2e.injectChatMessage.mutate({
      projectId,
      taskId: task.id,
      kind: "agent",
      agentId: coordinator.agentId,
      text: `Updated ${written.result_ref}.`,
    });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);

    await page.locator(`a.md-ref[href="${written.result_ref}"]`).first().click();
    const review = page.getByRole("dialog", { name: "Paging flow" });
    await expect(review.getByTestId("content-mode-new")).toHaveAttribute("aria-selected", "true", {
      timeout: UI_TIMEOUT,
    });
    const dialog = await openDiagramDialog(page, review.getByTestId("document-diff-new-body"));
    await selectDiagramLabel(dialog.getByTestId("diagram-dialog-canvas"), "Beta");
    await dialog.getByTestId("diagram-selection-comment").click({ timeout: UI_TIMEOUT });
    const editor = dialog.getByRole("textbox", { name: "What should change?" });
    await expect(editor).toBeFocused({ timeout: UI_TIMEOUT });
    await editor.fill("Name the second step.");
    await editor.press("Escape");
    await expect(dialog.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await review.getByRole("button", { name: "1 comment", exact: true }).click();
    const list = page.getByRole("dialog", { name: "Comments" });
    await expect(list.locator("[data-comment-id]")).toHaveText([
      /body: Beta.*Name the second step\./,
    ]);
  });

  test("change rail walks every change in both drawer modes", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // Instant reveals: each activation settles before the next is measured.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1200, height: 700 });
    const unique = suffix();
    const filler = (from: number, count: number, word: string) =>
      Array.from(
        { length: count },
        (_, i) =>
          `Paragraph ${String(from + i)} keeps the ${word} section long enough to scroll past the drawer.`,
      ).join("\n\n");
    const fenceLines = (mark: string) =>
      Array.from({ length: 50 }, (_, i) => {
        const line = i + 1;
        if (line === 3) return `"wide": "start${mark} ${"x".repeat(160)} end${mark}",`;
        // Lines 30-41 are replaced as one change taller than the block's lower half.
        if (line >= 30 && line <= 41) return `${mark}thirty${String(line)}`;
        if (line === 47) return `"fortyseven": "${mark}fortyseven",`;
        return `"line${String(line)}": ${String(line)},`;
      }).join("\n");
    const body = (mark: "old" | "new") =>
      [
        "# Navigation",
        // Every stop starts a screen away from the last, so each pill click
        // reveals exactly one: a stop already in view is never a pill target.
        filler(1, 14, "opening"),
        `Intro keeps the ${mark === "old" ? "first" : "ALPHA"} word.`,
        filler(15, 14, "early"),
        "```json",
        fenceLines(mark),
        "```",
        `Fence note keeps the ${mark === "old" ? "draft" : "INSERTED"} word.`,
        filler(29, 14, "middle"),
        // An edited heading right above a changed diagram: two stops.
        `## Diagram ${mark === "old" ? "draft" : "final"}`,
        "```mermaid",
        "graph TD",
        `  A[Start] --> B[Ship ${mark}]`,
        "```",
        filler(43, 20, "late"),
        `Closing keeps the ${mark === "old" ? "last" : "OMEGA"} word.`,
      ].join("\n\n");
    const document = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Navigation guide",
      kind: "general",
      body: body("old"),
      rationale: "Create the navigation base.",
    });
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `change-rail-${unique}`,
      title: "Walk document changes",
      content: "Propose the navigation guide changes.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await client.document.attach.mutate({
      projectId,
      documentId: document.id,
      taskId: task.id,
      revisionId: document.revisionId,
      role: "dependency",
      agentAccess: "edit",
    });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime?.runtimeId,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: `unc://${projectSlug}/document/${String(document.seq)}-1`,
      title: "Navigation guide, revised",
      body: body("new"),
      rationale: "Exercise every kind of change.",
    });

    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await page
      .getByTestId(`sidebar-document-unc://${projectSlug}/document/${String(document.seq)}`)
      .click({ timeout: UI_TIMEOUT });
    const drawer = page.getByRole("dialog", { name: "Navigation guide, revised" });
    // The rail walks the marked-up Changes body; New is the document alone.
    await drawer.getByTestId("content-mode-changes").click({ timeout: UI_TIMEOUT });
    const scroller = drawer.locator('[data-slot="scroll-area-viewport"]').first();
    const above = drawer.locator('[data-change-rail-dock="above"]');
    const below = drawer.locator('[data-change-rail-dock="below"]');
    const active = drawer.locator("[data-diff-active]");
    await expect(drawer.locator("[data-change-rail-bar]").first()).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // A change below the drawer, none above it yet.
    await expect(below).toBeVisible();
    await expect(above).toHaveCount(0);

    const frames = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve();
              });
            });
          }),
      );
    /** What the last activation marked, by a stable name. */
    const activeName = () =>
      active.evaluateAll((elements) =>
        elements
          .map((element) =>
            element.hasAttribute("data-diff-block")
              ? "diagram"
              : element.getAttribute("data-testid") === "document-diff-scalar-changes"
                ? "title"
                : element.textContent.trim().slice(0, 24),
          )
          .join("|"),
      );
    /** Outline / inset-shadow styles on the revealed change, none expected. */
    const activeStyling = () =>
      active.evaluateAll((elements) =>
        elements.flatMap((element) => [
          ...(getComputedStyle(element).outlineStyle === "none" ? [] : ["outline"]),
          ...[...element.querySelectorAll(":scope > .diff-code-insert, :scope > .diff-code-delete")]
            .filter((cell) => getComputedStyle(cell).boxShadow !== "none")
            .map(() => "box-shadow"),
        ]),
      );
    /** Clicks a pill until it unmounts, checking every reveal lands in view unstyled. */
    const walk = async (pill: typeof below) => {
      const seen: string[] = [];
      for (let step = 0; step < 30 && (await pill.count()) > 0; step++) {
        await pill.click();
        await expect(active.first()).toBeInViewport();
        expect(await activeStyling()).toEqual([]);
        seen.push(await activeName());
        await frames();
      }
      await expect(pill).toHaveCount(0);
      return seen;
    };

    const down = await walk(below);
    expect(down[0]).toContain("ALPHA");
    expect(down).toContain("draft|final");
    expect(down.at(-1)).toContain("OMEGA");
    // The active bar's ring is the reveal cue; the body change carries none.
    const currentBar = drawer.locator('[data-change-rail-bar][aria-current="true"]');
    await expect(currentBar).toBeVisible();
    expect(
      await currentBar.locator("span").evaluate((span) => getComputedStyle(span).boxShadow),
    ).not.toBe("none");
    await expect(above).toBeVisible();
    const up = await walk(above);
    expect(up[0]).toBe("diagram");
    expect(up.join(" ")).toContain("INSERTED");
    expect(up.at(-1)).toBe("title");
    // The revealed title/kind changes carry no outline, like a mark.
    expect(
      await drawer
        .getByTestId("document-diff-scalar-changes")
        .evaluate((element) => getComputedStyle(element).outlineStyle),
    ).toBe("none");

    // A bar under the mounted top pill is counted by it and is its first stop;
    // the title above stays the second.
    await scroller.evaluate((root) => {
      const alpha = [...root.querySelectorAll<HTMLElement>("[data-diff]")].find((element) =>
        element.textContent.includes("ALPHA"),
      );
      if (!alpha) throw new Error("ALPHA change missing");
      root.scrollTop += alpha.getBoundingClientRect().top - root.getBoundingClientRect().top - 12;
    });
    await frames();
    await expect(above).toHaveAccessibleName("2 changes above; go to nearest");
    await above.click();
    await expect(active.filter({ hasText: "ALPHA" }).first()).toBeInViewport();

    // Two changes hidden below a code block's visible lines: one edge control,
    // each click reveals the next, the partly visible one first. The first is
    // a 12-line replacement that still runs past the block after its reveal;
    // it keeps a bar of its own while its first line is shown.
    const fence = drawer.locator("pre").filter({ hasText: "newthirty" }).first();
    await fence.evaluate((pre) => {
      pre.scrollIntoView({ block: "center" });
      const thirty = [...pre.querySelectorAll<HTMLElement>("[data-diff]")].find((element) =>
        element.textContent.includes("newthirty"),
      );
      if (!thirty) throw new Error("fence edit missing");
      // Three pixels of line 30 stay visible at the block's bottom edge.
      pre.scrollTop += thirty.getBoundingClientRect().top - pre.getBoundingClientRect().bottom + 3;
    });
    await frames();
    const cluster = drawer.locator('[data-change-rail-cluster="bottom"]');
    await expect(cluster).toHaveCount(1);
    await expect(cluster).toHaveAccessibleName("2 hidden changes in this block");
    await cluster.click();
    await expect(active.filter({ hasText: "newthirty" }).first()).toBeInViewport();
    expect(await activeName()).not.toContain("fortyseven");
    await frames();
    await expect(cluster).toHaveAccessibleName("1 hidden change in this block");
    await cluster.click();
    await expect(active.filter({ hasText: "newfortyseven" }).first()).toBeInViewport();
    // Rewound by hand, both are hidden again and the nearer one comes first.
    await fence.evaluate((pre) => {
      pre.scrollTop = 0;
    });
    await frames();
    await expect(cluster).toHaveAccessibleName("2 hidden changes in this block");
    await cluster.click();
    await expect(active.filter({ hasText: "newthirty" }).first()).toBeInViewport();
    expect(await activeName()).not.toContain("fortyseven");

    // A short drawer (a landscape phone): the ▼ pill moves on from the
    // replacement although its block's bottom edge stays below the drawer.
    // Changes has no comment bar, so the drawer's scroll area is most of it.
    await page.setViewportSize({ width: 1200, height: 305 });
    await fence.evaluate((pre) => {
      pre.scrollTop = 0;
    });
    await scroller.evaluate((root) => {
      const pre = [...root.querySelectorAll("pre")].find((element) =>
        element.textContent.includes("newthirty"),
      );
      if (!pre) throw new Error("fence missing");
      root.scrollTop += pre.getBoundingClientRect().top - root.getBoundingClientRect().bottom + 10;
    });
    await frames();
    const shortWalk = await walk(below);
    expect(shortWalk.findIndex((name) => name.includes("thirty30"))).toBeGreaterThanOrEqual(0);
    expect(shortWalk.findIndex((name) => name.includes("fortyseven"))).toBeGreaterThan(
      shortWalk.findIndex((name) => name.includes("thirty30")),
    );
    expect(shortWalk.filter((name, index) => name === shortWalk[index - 1])).toEqual([]);

    // A narrow drawer: two edits on one long line share a bar; the second
    // click on it scrolls the block sideways to the far edit.
    await page.setViewportSize({ width: 700, height: 700 });
    await fence.evaluate((pre) => {
      pre.scrollTop = 0;
      pre.scrollLeft = 0;
      pre.scrollIntoView({ block: "center" });
    });
    await frames();
    const wideLine = drawer.getByRole("button", { name: /on this line\)$/ });
    await expect(wideLine).toHaveCount(1);
    await wideLine.click();
    await expect(active.filter({ hasText: "startnew" }).first()).toBeInViewport();
    await frames();
    const farEdit = drawer.locator("[data-diff]").filter({ hasText: "endnew" }).first();
    await expect(farEdit).not.toBeInViewport();
    await wideLine.click();
    await expect(farEdit).toHaveAttribute("data-diff-active", "");
    await expect(farEdit).toBeInViewport();

    // Expanded: the line diff's changed rows are walked the same way.
    await page.setViewportSize({ width: 1200, height: 700 });
    await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(drawer.locator("tbody.diff-hunk").first()).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.locator("[data-change-rail-bar]").first()).toBeVisible();
    await scroller.evaluate((root) => {
      root.scrollTop = 0;
    });
    await frames();
    // Hunks fold unchanged context, so the walk ends wherever the last
    // change is already on screen.
    const rowsDown = await walk(below);
    expect(rowsDown.length).toBeGreaterThan(0);
    await expect(
      drawer.locator("tr.diff-line").filter({ hasText: "OMEGA" }).first(),
    ).toBeInViewport();
    await walk(above);
    await expect(drawer.getByTestId("document-diff-scalar-changes")).toBeInViewport();

    // A line comment on a changed row: once that row is above the viewport,
    // its comment dock and the change dock both show, apart and each live.
    const alphaRow = drawer.locator("tr.diff-line").filter({ hasText: "ALPHA" }).first();
    await alphaRow.locator('[data-diff-side="new"][data-diff-line]').click();
    const lineEditor = drawer.getByRole("textbox", { name: "What should change?" });
    await lineEditor.fill("Say why ALPHA.");
    await lineEditor.press("ControlOrMeta+Enter");
    await expect(lineEditor).toHaveCount(0);
    const commentDock = drawer.locator(
      '[data-comment-rail="new"] [data-comment-rail-stack="above"]',
    );
    const scrollPast = () =>
      alphaRow.evaluate((row) => {
        const root = row.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
        if (!root) throw new Error("missing drawer scroller");
        root.scrollTop +=
          row.getBoundingClientRect().bottom - root.getBoundingClientRect().top + 60;
      });
    await scrollPast();
    await expect(commentDock).toBeVisible();
    await expect(above).toBeVisible();
    const commentBox = await commentDock.boundingBox();
    const changeBox = await above.boundingBox();
    if (!commentBox || !changeBox) throw new Error("missing dock");
    const apart =
      commentBox.x + commentBox.width <= changeBox.x ||
      changeBox.x + changeBox.width <= commentBox.x ||
      commentBox.y + commentBox.height <= changeBox.y ||
      changeBox.y + changeBox.height <= commentBox.y;
    expect(apart).toBe(true);
    await commentDock.click();
    await expect(lineEditor).toContainText("Say why ALPHA.");
    await lineEditor.press("Escape");
    await expect(lineEditor).toHaveCount(0);
    await scrollPast();
    await expect(above).toBeVisible();
    await above.click();
    await expect(active.filter({ hasText: "ALPHA" }).first()).toBeInViewport();
  });

  test("section strip follows the rendered diff modes and leaves the line diff", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1200, height: 700 });
    const unique = suffix();
    const filler = (word: string) =>
      Array.from(
        { length: 24 },
        (_, i) => `Paragraph ${String(i + 1)} keeps the ${word} section long enough to scroll.`,
      ).join("\n\n");
    // A lone h1 title over three h2 sections: the strip offers the sections.
    const body = (mark: "old" | "new") =>
      [
        "# Sectioned guide",
        "## Alpha",
        `Alpha keeps the ${mark === "old" ? "first" : "REVISED"} word.`,
        filler("alpha"),
        "## Beta",
        filler("beta"),
        "## Gamma",
        filler("gamma"),
      ].join("\n\n");
    const document = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Sectioned guide",
      kind: "general",
      body: body("old"),
      rationale: "Create the sectioned base.",
    });
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `section-strip-${unique}`,
      title: "Revise the sectioned guide",
      content: "Propose the sectioned guide changes.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await client.document.attach.mutate({
      projectId,
      documentId: document.id,
      taskId: task.id,
      revisionId: document.revisionId,
      role: "dependency",
      agentAccess: "edit",
    });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId,
      wireName: "coordinator",
      state: "working",
      runtimeId: fakeRuntime?.runtimeId,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    const mcp = await createE2eMcpClient(baseURL(), {
      projectId,
      task: `task_${String(task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: `unc://${projectSlug}/document/${String(document.seq)}-1`,
      title: "Sectioned guide",
      body: body("new"),
      rationale: "Revise one section.",
    });

    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await page
      .getByTestId(`sidebar-document-unc://${projectSlug}/document/${String(document.seq)}`)
      .click({ timeout: UI_TIMEOUT });
    const drawer = page.getByRole("dialog", { name: "Sectioned guide" });
    await drawer.getByTestId("content-mode-changes").click({ timeout: UI_TIMEOUT });
    const strip = drawer.getByTestId("document-section-strip");
    const tickNames = () =>
      strip
        .locator("div > button")
        .evaluateAll((ticks) => ticks.map((tick) => tick.getAttribute("aria-label")));
    const tick = (name: string) => strip.getByRole("button", { name, exact: true });
    const scroller = drawer
      .getByTestId("document-diff-review-root")
      .locator('[data-slot="scroll-area-viewport"]')
      .first();
    /** A heading's distance below the drawer body's top edge. */
    const headingTop = (name: string) =>
      drawer
        .getByTestId("document-diff-field-body")
        .getByRole("heading", { name, exact: true })
        .evaluate((heading) => {
          const viewport = heading.closest('[data-slot="scroll-area-viewport"]');
          if (!viewport) throw new Error("heading outside the scroller");
          return heading.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        });

    await expect.poll(tickNames, { timeout: UI_TIMEOUT }).toEqual(["Alpha", "Beta", "Gamma"]);
    await expect(strip).toHaveCSS("opacity", "1");
    // The card opens over the body below the header, and paints over it.
    const card = drawer.getByTestId("document-section-card");
    await tick("Alpha").hover();
    await expect(card).toContainText("Alpha");
    expect(
      await card.evaluate((el) => {
        const box = el.getBoundingClientRect();
        // The card ignores the pointer; hit-test it as if it did not.
        (el as HTMLElement).style.pointerEvents = "auto";
        const hit = window.document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        );
        (el as HTMLElement).style.pointerEvents = "";
        return el.contains(hit);
      }),
    ).toBe(true);
    // A jump lands the heading 16px under the scroller's top edge.
    await tick("Gamma").click();
    await expect.poll(() => headingTop("Gamma")).toBeCloseTo(16, -1);
    await expect(tick("Gamma")).toHaveAttribute("aria-current", "location");

    // New renders other heading elements, so the held Gamma tick lets go: a
    // scroll with no gesture behind it lands on the first section.
    await drawer.getByTestId("content-mode-new").click();
    await expect.poll(tickNames).toEqual(["Alpha", "Beta", "Gamma"]);
    await scroller.evaluate((root) => {
      root.scrollTop = 0;
    });
    await expect(tick("Alpha")).toHaveAttribute("aria-current", "location");
    await tick("Beta").click();
    await expect.poll(() => headingTop("Beta")).toBeCloseTo(16, -1);

    await drawer.getByTestId("content-mode-old").click();
    await expect.poll(tickNames).toEqual(["Alpha", "Beta", "Gamma"]);

    // The line diff renders no headings: no strip.
    await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(drawer.locator("tbody.diff-hunk").first()).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(strip).toHaveCount(0);
  });
});
