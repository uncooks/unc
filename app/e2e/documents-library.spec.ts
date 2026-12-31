import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { holdSelectionChange } from "./helpers/editor";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { switchSidebarMode } from "./helpers/sidebar";
import { createTrpcClient } from "./helpers/trpc-client";
import {
  actionReadFailure,
  failNextDocumentReload,
  holdNextDocumentReload,
  rewriteQuery,
} from "./helpers/trpc-request-capture";
import { unroute } from "./helpers/routes";

async function setupDocumentProject(page: Page, request: APIRequestContext) {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const suffix = `${String(Date.now()).slice(-7)}${crypto.randomUUID().replaceAll("-", "").slice(0, 5)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-documents-${suffix}@example.com`,
    password: "password12345",
    handle: `pw-documents-${suffix}`,
    organizationHandle: `documents-e2e-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookieHeader = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL, cookieHeader);
  const projectSlug = `documents-project-${suffix}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: projectSlug,
    defaultKinds: false,
  });
  const coordinator = await client.role.create.mutate({
    projectId: project.id,
    name: "documents-coordinator",
    description: "Documents route fixture",
    systemPrompt: "Coordinate document work",
    agent: { type: "claude", model: "claude" },
  });
  if (!coordinator) throw new Error("failed to create document role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "documents-workflow",
    coordinatorRoleId: coordinator.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("failed to create document workflow");
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `documents-task-${suffix}`,
    title: "Document access task",
    content: "Document access fixture.",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  // The kind vocabulary is per-project and user-defined; a project starts with
  // only the reserved kinds, so the fixtures below have to define what they use.
  for (const name of ["product-spec", "tech-spec", "notes", "brief"]) {
    await client.document.createKind.mutate({
      projectId: project.id,
      name,
      description: `E2E ${name} documents.`,
    });
  }
  const document = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Project handbook",
    kind: "product-spec",
    body: "## Stable section\n\nHistorical content.",
    rationale: "Create the browser document fixture.",
  });
  return { seed, client, project, projectSlug, task, document, suffix };
}

/**
 * The full document estate: one of every backing, placement and retention pin
 * the panel has to describe, plus a task whose deletion has to leave its
 * document's provenance behind.
 */
async function setupDocumentFixtures(page: Page, request: APIRequestContext) {
  const base = await setupDocumentProject(page, request);
  const { client, project, task, suffix } = base;
  const taskDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "task",
    taskId: task.id,
    title: "Task launch notes",
    kind: "notes",
    body: "## Launch\n\nTask-owned notes.",
    rationale: "Create the promotion fixture.",
  });
  const pinnedDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Pinned policy",
    kind: "tech-spec",
    body: "## Policy\n\nKeep this document.",
    rationale: "Create the pinned deletion fixture.",
  });
  const resultPinnedDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Result evidence",
    kind: "brief",
    body: "## Evidence\n\nThis exact revision belongs to a Result.",
    rationale: "Create the Result pin fixture.",
  });
  const attachmentPinnedDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Attached operating guide",
    kind: "tech-spec",
    body: "## Guide\n\nThis document is attached to a task.",
    rationale: "Create the attachment pin fixture.",
  });
  const providerDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Provider launch brief",
    kind: "brief",
    body: "## Provider\n\nRead from Notion.",
    rationale: "Create the provider fixture.",
  });
  const canvasDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "task",
    taskId: task.id,
    title: "Canvas working notes",
    kind: "notes",
    body: "## Canvas\n\nMirrored working notes.",
    rationale: "Create the Canvas fixture.",
  });
  const deletedSourceTask = await client.task.create.mutate({
    projectId: project.id,
    workflowId: task.workflowId,
    slug: `deleted-source-${suffix}`,
    title: "Deleted source planning task",
    content: "Source task removed after its document is retained.",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  const deletedSourceDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "task",
    taskId: deletedSourceTask.id,
    title: "Retained launch decision",
    kind: "brief",
    body: "## Decision\n\nKeep this source snapshot after task deletion.",
    rationale: "Create the deleted-source fixture.",
  });
  await client.e2e.seedDocumentLibraryStates.mutate({
    projectId: project.id,
    pinnedDocumentId: pinnedDocument.id,
    resultPinnedDocumentId: resultPinnedDocument.id,
    providerDocumentId: providerDocument.id,
    canvasDocumentId: canvasDocument.id,
    deletedSourceDocumentId: deletedSourceDocument.id,
    deletedSourceTaskId: deletedSourceTask.id,
    sourceTaskId: task.id,
  });
  await client.document.attach.mutate({
    projectId: project.id,
    documentId: attachmentPinnedDocument.id,
    taskId: task.id,
    revisionId: attachmentPinnedDocument.revisionId,
    role: "reference",
    agentAccess: "read",
  });
  return {
    ...base,
    taskDocument,
    pinnedDocument,
    resultPinnedDocument,
    attachmentPinnedDocument,
    providerDocument,
    canvasDocument,
    deletedSourceTask,
    deletedSourceDocument,
  };
}

function documentUrl(
  seed: { organizationHandle: string },
  projectSlug: string,
  seq: number,
  actingTaskId?: string,
): string {
  const base = `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(seq)}`;
  return actingTaskId ? `${base}?actingTaskId=${encodeURIComponent(actingTaskId)}` : base;
}

test("Docs pane groups documents by kind, folds From tasks, remembers folds, and pages a group", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, task, document, taskDocument } =
    await setupDocumentFixtures(page, request);

  await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
  await switchSidebarMode(page, "docs");
  const pane = page.getByTestId("sidebar-docs-pane");
  await expect(pane).toBeVisible();
  const group = (slot: string) => pane.getByTestId(`sidebar-docs-group-${project.id}-${slot}`);
  const divider = (slot: string) => pane.getByTestId(`sidebar-docs-divider-${project.id}-${slot}`);

  // One group per kind with library documents, in name order, then From tasks.
  await expect
    .poll(async () =>
      pane
        .locator(`[data-testid^="sidebar-docs-group-${project.id}-"]`)
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
    )
    .toEqual(
      ["kind-brief", "kind-product-spec", "kind-tech-spec", "from-tasks"].map(
        (slot) => `sidebar-docs-group-${project.id}-${slot}`,
      ),
    );

  // Kind groups start open; From tasks starts closed.
  await expect(divider("kind-product-spec")).toHaveAttribute("aria-expanded", "true");
  const documentLink = group("kind-product-spec").getByTestId(
    `sidebar-document-link-${document.id}`,
  );
  await expect(documentLink).toBeVisible();
  // Rows read like task rows: the number, then the title, no icon.
  await expect(documentLink).toHaveText(`#${String(document.seq)}Project handbook`);
  await expect(documentLink.locator("svg")).toHaveCount(0);
  const fromTasks = divider("from-tasks");
  await expect(fromTasks).toHaveAttribute("aria-expanded", "false");
  await expect(fromTasks).toHaveAttribute("title", /^From tasks, \d+ documents$/);
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toHaveCount(0);
  await fromTasks.click();
  const taskDocumentLink = group("from-tasks").getByTestId(
    `sidebar-document-link-${taskDocument.id}`,
  );
  await expect(taskDocumentLink).toBeVisible();
  await expect(taskDocumentLink).toHaveText(`#${String(taskDocument.seq)}Task launch notes`);
  await expect(taskDocumentLink.locator("svg")).toHaveCount(0);

  // Folds are stored per user: a reload keeps an opened From tasks and a
  // closed kind group.
  await divider("kind-product-spec").click();
  await expect(pane.getByTestId(`sidebar-document-link-${document.id}`)).toHaveCount(0);
  await page.reload();
  await switchSidebarMode(page, "docs");
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toBeVisible();
  await expect(divider("kind-product-spec")).toHaveAttribute("aria-expanded", "false");
  await expect(pane.getByTestId(`sidebar-document-link-${document.id}`)).toHaveCount(0);
  await divider("kind-product-spec").click();
  await expect(pane.getByTestId(`sidebar-document-link-${document.id}`)).toBeVisible();

  // Opening a task document reveals its closed group once; a collapse after
  // that holds.
  await fromTasks.click();
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toHaveCount(0);
  await page.goto(documentUrl(seed, projectSlug, taskDocument.seq));
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toHaveClass(
    /task-sel/,
  );
  await fromTasks.click();
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toHaveCount(0);
  await fromTasks.click();
  await expect(pane.getByTestId(`sidebar-document-link-${taskDocument.id}`)).toBeVisible();

  // A task document carries its source task, and that id is its own link — the
  // row opens the document, the id opens the task that produced it.
  const sourceLink = pane.getByTestId(`sidebar-document-source-${taskDocument.id}`);
  await expect(sourceLink).toHaveText(`→#${String(task.number)}`);
  await sourceLink.click();
  await expect(page).toHaveURL(new RegExp(`/${String(task.number)}$`));

  // Opening a document switches the rail back to Docs on its own and selects
  // the row, the same reveal a task gets in the pane that owns it.
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  await expect(page.getByTestId("sidebar-mode-docs")).toHaveAttribute("aria-pressed", "true");
  await expect(pane.getByTestId(`sidebar-document-link-${document.id}`)).toHaveClass(/task-sel/);

  // A group pages at 20; the seeded 55 `general` documents put a load-more
  // under that group.
  await client.e2e.seedDocumentListContinuation.mutate({ projectId: project.id, count: 55 });
  await page.reload();
  const generalGroup = group("kind-general");
  const more = pane.getByTestId(`sidebar-docs-more-${project.id}-kind-general`);
  await expect(more).toBeVisible();
  const rowsBefore = await generalGroup.locator('[data-testid^="sidebar-document-link-"]').count();
  expect(rowsBefore).toBe(20);
  await more.click();
  await expect
    .poll(async () => generalGroup.locator('[data-testid^="sidebar-document-link-"]').count())
    .toBeGreaterThan(rowsBefore);
});

test("Docs pane promotes a task document from its row's hover button", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, document, taskDocument } =
    await setupDocumentFixtures(page, request);

  await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
  await switchSidebarMode(page, "docs");
  const pane = page.getByTestId("sidebar-docs-pane");
  const group = (slot: string) => pane.getByTestId(`sidebar-docs-group-${project.id}-${slot}`);
  await pane.getByTestId(`sidebar-docs-divider-${project.id}-from-tasks`).click();
  const row = group("from-tasks").getByTestId(`sidebar-document-link-${taskDocument.id}`);
  await expect(row).toBeVisible();
  const promote = pane.getByTestId(`sidebar-document-promote-${taskDocument.id}`);

  // Library rows have nothing to promote; a task row's control waits for the
  // pointer or keyboard focus.
  await expect(pane.getByTestId(`sidebar-document-link-${document.id}`)).toBeVisible();
  await expect(pane.getByTestId(`sidebar-document-promote-${document.id}`)).toHaveCount(0);
  await expect(promote).toBeHidden();
  await row.focus();
  await expect(promote).toBeVisible();
  await row.blur();
  await expect(promote).toBeHidden();
  await row.hover();
  await expect(promote).toBeVisible();

  await promote.click();
  await expect(page).toHaveURL(new RegExp(`/${projectSlug}$`));
  const dialog = page.getByRole("dialog", {
    name: `Promote doc_${String(taskDocument.seq)} to the Library?`,
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Promote document" }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await client.document.get.query({ projectId: project.id, documentId: taskDocument.id }))
          .placement,
    )
    .toBe("library");

  // The row leaves From tasks for its kind group, where it offers no Promote.
  await expect(
    group("kind-notes").getByTestId(`sidebar-document-link-${taskDocument.id}`),
  ).toBeVisible();
  await expect(
    group("from-tasks").getByTestId(`sidebar-document-link-${taskDocument.id}`),
  ).toHaveCount(0);
  await expect(promote).toHaveCount(0);
});

test("document panel promotes a task document and freezes an attachment's revision", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, task, taskDocument, attachmentPinnedDocument } =
    await setupDocumentFixtures(page, request);

  // Promote: a task document becomes Library, permanently.
  await page.goto(documentUrl(seed, projectSlug, taskDocument.seq));
  const panel = page.getByTestId("document-meta-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Task document", { exact: true })).toBeVisible();
  await expect(panel.getByTestId("document-task-link")).toContainText(String(task.number));
  await page.getByTestId("document-actions").click();
  await page.getByRole("menuitem", { name: "Promote to Library" }).click();
  await page.getByRole("button", { name: "Promote document" }).click();
  await expect
    .poll(
      async () =>
        (await client.document.get.query({ projectId: project.id, documentId: taskDocument.id }))
          .placement,
    )
    .toBe("library");
  await expect(panel.getByText("Library", { exact: true })).toBeVisible();

  // Attachment access is acting-task-relative, so the controls only appear when
  // the route carries the task that is asking.
  await page.goto(documentUrl(seed, projectSlug, attachmentPinnedDocument.seq, task.id));
  await expect(panel.getByText("Read only", { exact: true })).toBeVisible();
  await page.getByLabel("Agent access for Attached operating guide").click();
  await page.getByRole("option", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Update access" }).click();
  await expect(panel.getByText("Edit", { exact: true })).toBeVisible();

  // The freeze: the attachment keeps the revision it consumed even after the
  // live document moves on, so an agent's view never advances silently.
  //
  // Asserted against the projection, not the DOM: the consumed revision id is
  // no longer shown — it is a ULID nobody reads off a rail — and the invariant
  // it guards is about what an agent is served, not about what is on screen.
  const attachedBefore = await client.document.get.query({
    projectId: project.id,
    documentId: attachmentPinnedDocument.id,
    actingTaskId: task.id,
  });
  const consumed = attachedBefore.attachment?.consumedRevisionId;
  expect(consumed).toBeTruthy();
  const current = await client.document.get.query({
    projectId: project.id,
    documentId: attachmentPinnedDocument.id,
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: attachmentPinnedDocument.id,
    version: current.version,
    title: current.title,
    kind: current.kind,
    body: `${current.body}\n\nAdvance the live revision.`,
    rationale: "Advance past the consumed revision.",
  });
  await page.reload();
  await expect
    .poll(
      async () =>
        (
          await client.document.get.query({
            projectId: project.id,
            documentId: attachmentPinnedDocument.id,
          })
        ).revision.id,
    )
    .not.toBe(consumed);
  await expect
    .poll(
      async () =>
        (
          await client.document.get.query({
            projectId: project.id,
            documentId: attachmentPinnedDocument.id,
            actingTaskId: task.id,
          })
        ).attachment?.consumedRevisionId,
    )
    .toBe(consumed);

  await page.getByRole("button", { name: "Detach" }).click();
  await expect(page.getByRole("button", { name: "Attach to task" })).toBeVisible();
});

test("attachment refusals belong to open Details, and fall back to one toast after it closes", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { client, project, projectSlug, document, suffix } = await setupDocumentProject(
    page,
    request,
  );
  const host = await client.task.create.mutate({
    projectId: project.id,
    slug: `drawer-attach-${suffix}`,
    title: "Open attachment controls",
    content: `Read [the handbook](unc://${projectSlug}/document/${String(document.seq)}).`,
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await gotoResolved(page, `/api/go/task/${host.id}`);
  const expand = page.getByRole("button", { name: "Expand description" });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole("link", { name: "the handbook", exact: true }).click();
  const drawer = page.getByTestId("document-drawer");
  const details = drawer.getByRole("button", { name: /^Details/ });
  await details.click();
  const panel = drawer.getByTestId("document-meta-panel");
  const inline = panel.getByTestId("document-mutation-refusal");
  const notice = page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE });
  for (const [procedure, name] of [
    ["document.updateAttachmentAccess", "Update access"],
    ["document.detach", "Detach"],
    ["document.attach", "Attach to task"],
  ]) {
    if (!procedure || !name) throw new Error("Missing attachment action");
    const button = panel.getByRole("button", { name, exact: true });
    const gate = await gateCommandProcedure(page, procedure);
    try {
      await button.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("refuse");
      await expect(inline).toHaveText(REFUSAL_MESSAGE);
      if (procedure === "document.detach") await expect(inline).toBeInViewport({ ratio: 1 });
      await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
      await expect(notice).toHaveCount(0);

      gate.hold();
      await button.click();
      await expect.poll(() => gate.calls.length).toBe(2);
      await expect(inline).toHaveCount(0);
      await details.click();
      await expect(details).toHaveAttribute("aria-expanded", "false");
      gate.release("refuse");
      await expect(notice).toHaveCount(1);
      await details.click();
      await expect(inline).toHaveCount(0);
      await expect(notice).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await gate.dispose();
    }
    if (procedure === "document.updateAttachmentAccess") {
      const accessFact = panel
        .getByText("Agent access", { exact: true })
        .locator("..")
        .filter({ hasNot: page.getByRole("combobox") });
      await expect(accessFact.getByText("Edit", { exact: true })).toBeVisible();
      await panel.getByRole("combobox", { name: "Agent access for Project handbook" }).click();
      await page.getByRole("option", { name: "Read", exact: true }).click();
      await expect(accessFact.getByText("Edit", { exact: true })).toBeVisible();
      await button.click();
      await expect(accessFact.getByText("Read only", { exact: true })).toBeVisible();
    } else {
      await button.click();
      const nextAction = procedure === "document.attach" ? "Detach" : "Attach to task";
      await expect(panel.getByRole("button", { name: nextAction, exact: true })).toBeVisible();
    }
  }
});

test("provider-backed document reports verification facts and refuses native writes", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, providerDocument, pinnedDocument } =
    await setupDocumentFixtures(page, request);

  await page.goto(documentUrl(seed, projectSlug, providerDocument.seq));
  const details = page.getByTestId("document-provider-live-details");
  await expect(details).toBeVisible();
  await expect(page.getByTestId("document-provider-read-only")).toContainText(
    "Native editing and deletion are unavailable",
  );
  await expect(details).toContainText("Notion workspace (MCP)");
  await expect(details.getByTestId("document-provider-details-verification-status")).toHaveText(
    "Unverified",
  );
  await expect(details).toContainText("Available");
  await expect(details).toContainText("Retained by provider binding");

  // A provider binding is the authority, so neither native action is offered
  // here — the header has no actions menu — and the server refuses a delete
  // even when asked directly.
  await expect(page.getByTestId("document-view-title")).toBeVisible();
  await expect(page.getByTestId("document-actions")).toHaveCount(0);
  await expect(
    client.document.delete.mutate({
      projectId: project.id,
      documentId: providerDocument.id,
      version: 1,
      rationale: "Attempt a refused native delete.",
    }),
  ).rejects.toThrow(/provider-backed/);

  // An observation that stops being available says so, and stops claiming a
  // provider revision it can no longer read.
  await client.e2e.seedUnavailableDocumentObservation.mutate({
    projectId: project.id,
    documentId: providerDocument.id,
  });
  await page.reload();
  await expect(details).toContainText("Unavailable");
  await expect(
    details.getByTestId("document-provider-details-provider-revision-identity"),
  ).toHaveText("Not reported");

  // Retention refusal stays with the delete action.
  await page.goto(documentUrl(seed, projectSlug, pinnedDocument.seq));
  await page.getByTestId("document-actions").click();
  await page.getByTestId("document-delete").click();
  await page.getByLabel("Delete rationale").fill("Attempt a pinned delete.");
  await page.getByRole("button", { name: "Delete document" }).click();
  await expect(page.getByTestId("document-mutation-refusal")).toHaveCount(0);
  // The dialog keeps the rationale for retry.
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.getByRole("alert")).toContainText("retention");
  await expect(deleteDialog.getByLabel("Delete rationale")).toHaveText("Attempt a pinned delete.");
});

/** Every POST to one tRPC procedure, batched or not. */
function capturePosts(page: Page, procedure: string): string[] {
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname.split("/api/trpc/")[1] ?? "";
    if (path.split(",").includes(procedure)) bodies.push(request.postData() ?? "");
  });
  return bodies;
}

async function failNext(page: Page, procedure: string) {
  await page.route("**/api/trpc/**", async (route) => {
    if (route.request().url().includes(procedure)) {
      await route.abort("connectionfailed");
      return;
    }
    await route.fallback();
  });
}

test("promote and delete dialogs: a blank promote sends nothing, a failure keeps the dialog and text, Mod-Enter lands and closes", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, task, document } = await setupDocumentProject(
    page,
    request,
  );
  const taskDocument = await client.document.create.mutate({
    projectId: project.id,
    placement: "task",
    taskId: task.id,
    title: "Task rollout notes",
    kind: "notes",
    body: "## Rollout\n\nTask-owned notes.",
    rationale: "Create the promotion fixture.",
  });

  const promotes = capturePosts(page, "document.promote");
  await page.goto(documentUrl(seed, projectSlug, taskDocument.seq));
  await page.getByTestId("document-actions").click();
  await page.getByRole("menuitem", { name: "Promote to Library" }).click();
  const promoteDialog = page.getByRole("dialog", { name: /Promote doc_/ });
  const promoteRationale = promoteDialog.getByRole("textbox", { name: "Promote rationale" });
  await expect(promoteRationale).toBeFocused();
  await expect(promoteRationale).toHaveAttribute("aria-required", "true");
  await expect(promoteRationale).toHaveText("Promote this task document to the project Library");

  // `fill("")` selects the text by script and presses Delete. Holding
  // `selectionchange` back puts the key ahead of it, the order a busy page
  // produces: the editor must still clear what the browser shows selected.
  const releasePromoteSelection = await holdSelectionChange(page);
  await promoteRationale.fill("");
  await expect(promoteRationale).toHaveText("");
  await promoteRationale.press("ControlOrMeta+Enter");
  await releasePromoteSelection();
  await expect(promoteDialog.getByRole("button", { name: "Promote document" })).toBeDisabled();
  await page.waitForTimeout(500);
  expect(promotes).toHaveLength(0);

  await promoteRationale.fill("Promote after the rollout review.");
  await failNext(page, "document.promote");
  await promoteRationale.press("ControlOrMeta+Enter");
  await expect(promoteDialog.getByRole("alert")).toBeVisible({ timeout: 20_000 });
  await expect(promoteDialog).toBeVisible();
  await expect(promoteRationale).toHaveText("Promote after the rollout review.");
  await unroute(page, "**/api/trpc/**");

  await promoteRationale.press("ControlOrMeta+Enter");
  await expect(promoteDialog).toHaveCount(0, { timeout: 20_000 });
  expect(promotes).toHaveLength(2);
  expect(promotes[1]).toContain("Promote after the rollout review.");
  await expect
    .poll(
      async () =>
        (await client.document.get.query({ projectId: project.id, documentId: taskDocument.id }))
          .placement,
    )
    .toBe("library");

  const deletes = capturePosts(page, "document.delete");
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  await page.getByTestId("document-actions").click();
  await page.getByTestId("document-delete").click();
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  const deleteRationale = deleteDialog.getByRole("textbox", { name: "Delete rationale" });
  await expect(deleteRationale).toBeFocused();
  await expect(deleteRationale).not.toHaveAttribute("aria-required", "true");
  await expect(deleteDialog.getByRole("button", { name: "Delete document" })).toBeEnabled();

  await deleteRationale.fill("The handbook moved to the wiki.");
  await failNext(page, "document.delete");
  await deleteDialog.getByRole("button", { name: "Delete document" }).click();
  await expect(deleteDialog.getByTestId("document-delete-refusal")).toBeVisible({
    timeout: 20_000,
  });
  await expect(deleteDialog.getByRole("button", { name: "Reload latest" })).toHaveCount(0);
  await expect(deleteDialog).toBeVisible();
  await expect(deleteRationale).toHaveText("The handbook moved to the wiki.");
  await unroute(page, "**/api/trpc/**");

  await deleteRationale.press("ControlOrMeta+Enter");
  await expect(deleteDialog).toHaveCount(0, { timeout: 20_000 });
  expect(deletes).toHaveLength(2);
  expect(deletes[1]).toContain("The handbook moved to the wiki.");
  await expect(
    client.document.get.query({ projectId: project.id, documentId: document.id }),
  ).rejects.toThrow();
});

const staleDeleteRefusal =
  "This document changed after you opened it. Reload the latest version before deleting it.";
const unsavedDraft = {
  title: "Unsaved handbook title",
  body: "A private draft of the handbook.",
  kind: "brief",
  rationale: "Explain the private edits before publishing them.",
};

function documentDraftFields(page: Page) {
  const editor = page.getByTestId("document-editor");
  // The dialog makes the editor inert, but the draft's values remain readable.
  return {
    title: editor.locator('input[aria-label="Document title"]'),
    body: editor.locator('[aria-label="Document body"]'),
    kind: editor.locator('select[aria-label="Document kind"]'),
    rationale: editor.locator('[aria-label="Save rationale"]'),
  };
}

async function expectUnsavedDraft(page: Page) {
  const { title, body, kind, rationale } = documentDraftFields(page);
  await expect(title).toHaveValue(unsavedDraft.title);
  await expect(body).toHaveText(unsavedDraft.body);
  await expect(kind).toHaveValue(unsavedDraft.kind);
  await expect(rationale).toHaveText(unsavedDraft.rationale);
}

async function openLibraryDelete(page: Page) {
  await page.getByTestId("document-actions").click();
  await page.getByTestId("document-delete").click();
  const dialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  const rationale = dialog.getByRole("textbox", { name: "Delete rationale" });
  await expect(rationale).toBeFocused();
  return {
    dialog,
    rationale,
    remove: dialog.getByRole("button", { name: "Delete document" }),
    reload: dialog.getByRole("button", { name: "Reload latest" }),
    cancel: dialog.getByRole("button", { name: "Cancel" }),
    refusal: dialog.getByTestId("document-delete-refusal"),
  };
}

async function setupOpenDocument(page: Page, request: APIRequestContext, mode: "edit" | "read") {
  const fixture = await setupDocumentProject(page, request);
  const { client, document, project, projectSlug, seed } = fixture;
  let subscribed = false;
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws/user") return;
    socket.on("framereceived", ({ payload }) => {
      if ((JSON.parse(String(payload)) as { type?: string }).type === "noticesChanged") {
        subscribed = true;
      }
    });
  });
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  const readingBody = page.getByTestId("document-revision-body");
  await expect(readingBody).toContainText("Historical content.");
  if (mode === "edit") {
    await page.getByTestId("document-edit").click();
    const { title, body, kind, rationale } = documentDraftFields(page);
    await title.fill(unsavedDraft.title);
    await body.fill(unsavedDraft.body);
    await expect(kind.locator("option", { hasText: unsavedDraft.kind })).toHaveCount(1);
    await kind.selectOption(unsavedDraft.kind);
    await rationale.fill(unsavedDraft.rationale);
    await expectUnsavedDraft(page);
  }
  await expect.poll(() => subscribed).toBe(true);
  const saveAsPeer = () =>
    client.document.update.mutate({
      projectId: project.id,
      documentId: document.id,
      version: document.version,
      kind: "product-spec",
      title: "Revised project handbook",
      body: updatedBody,
      rationale: "Publish a newer revision while the document is open.",
    });
  return { ...fixture, readingBody, saveAsPeer };
}

const updatedBody = "The updated handbook has a different body.";

async function setupStaleDelete(page: Page, request: APIRequestContext, mode: "edit" | "read") {
  const { saveAsPeer, ...fixture } = await setupOpenDocument(page, request, mode);
  // Let the update notification's background read finish before intercepting
  // the explicit reload in the failure case.
  const backgroundRead = page.waitForResponse(
    async (response) =>
      response.ok() &&
      response.request().method() === "GET" &&
      response.url().includes("document.get") &&
      (await response.text()).includes(updatedBody),
  );
  const newer = await saveAsPeer();
  await backgroundRead;
  return { ...fixture, newer };
}

test("a failed background refresh keeps the unsaved draft and the open Delete dialog, and Retry reads the newer revision", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { document, saveAsPeer } = await setupOpenDocument(page, request, "edit");
  const { dialog, rationale, cancel } = await openLibraryDelete(page);
  const rationaleText = "Remove the handbook once the wiki is live.";
  await rationale.fill(rationaleText);

  let failedReads = 0;
  const failDocumentReads = (route: Route) =>
    rewriteQuery(
      route,
      "document.get",
      () => {
        failedReads += 1;
        return actionReadFailure();
      },
      { name: "documentId", value: document.id },
    );
  await page.route("**/api/trpc/**", failDocumentReads);
  await saveAsPeer();

  // The first attempt and its three retries all fail.
  const notice = page.getByTestId("document-refresh-error");
  await expect(notice).toBeVisible({ timeout: 20_000 });
  expect(failedReads).toBeGreaterThanOrEqual(4);
  await expect(page.getByTestId("unc-ref-error")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(rationale).toHaveText(rationaleText);
  await expectUnsavedDraft(page);
  await cancel.click();
  await expect(dialog).toHaveCount(0);

  await page.unroute("**/api/trpc/**", failDocumentReads);
  const newerRead = page.waitForResponse(
    async (response) =>
      response.ok() &&
      response.url().includes("document.get") &&
      (await response.text()).includes(updatedBody),
  );
  await notice.getByRole("button", { name: "Retry" }).click();
  await newerRead;
  await expect(notice).toHaveCount(0);
  await expectUnsavedDraft(page);
});

test("stale delete from Edit refuses only in its dialog and reloads the version before retry", async ({
  page,
  request,
}) => {
  const { client, project, document, newer } = await setupStaleDelete(page, request, "edit");
  const deletes = await gateCommandProcedure(page, "document.delete");
  deletes.release();
  const conflict = page.getByTestId("document-conflict");
  const toasts = page.locator("[data-sonner-toast]");
  await expectUnsavedDraft(page);
  const rationaleText = "Remove the old handbook after reviewing its latest content.";
  try {
    const first = await openLibraryDelete(page);
    await first.rationale.fill(rationaleText);
    await first.remove.click();
    await expect(first.refusal).toBeVisible();
    await expect(conflict, "A delete refusal must not also render above Save").toHaveCount(0);
    await expect(first.refusal).toContainText(staleDeleteRefusal);
    await expect(first.refusal.getByRole("button", { name: "Reload latest" })).toBeVisible();
    await expect(toasts).toHaveCount(0);
    await first.cancel.click();
    await expect(first.dialog).toHaveCount(0);
    await expect(page.getByTestId("document-save-bar")).toBeVisible();
    await expect(conflict).toHaveCount(0);

    const retry = await openLibraryDelete(page);
    await expect(retry.refusal).toHaveCount(0);
    await retry.rationale.fill(rationaleText);
    await retry.remove.click();
    await expect(retry.refusal).toContainText(staleDeleteRefusal);
    await retry.reload.click();
    await expect(retry.refusal).toHaveCount(0);
    await expect(retry.dialog).toBeVisible();
    await expect(retry.rationale).toHaveText(rationaleText);
    await expect(retry.rationale).toBeFocused();
    await expectUnsavedDraft(page);
    await expect(conflict).toHaveCount(0);
    await expect(toasts).toHaveCount(0);
    await retry.remove.click();
    await expect(retry.dialog).toHaveCount(0);
    expect(deletes.calls.map(({ input }) => input.version)).toEqual([
      document.version,
      document.version,
      newer.version,
    ]);
    expect(deletes.calls.at(-1)?.input).toMatchObject({
      documentId: document.id,
      rationale: rationaleText,
    });
    await expect(
      client.document.get.query({ projectId: project.id, documentId: document.id }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  } finally {
    await deletes.dispose();
  }
});

test("cancelling Delete during a successful reload leaves the unsaved draft untouched", async ({
  page,
  request,
}) => {
  const { document } = await setupStaleDelete(page, request, "edit");
  const initial = await openLibraryDelete(page);
  await initial.remove.click();
  await expect(initial.refusal).toContainText(staleDeleteRefusal);
  const heldRead = await holdNextDocumentReload(page, document.id);
  try {
    await initial.reload.click();
    const reloadRequest = await heldRead.arrived;
    await expect(initial.remove).toBeDisabled();
    await initial.cancel.click();
    await expect(initial.dialog).toHaveCount(0);
    const reopened = await openLibraryDelete(page);
    expect
      .soft(await reopened.remove.isEnabled(), "A read from a closed dialog cannot block Delete")
      .toBe(true);
    await expect(reopened.refusal).toHaveCount(0);
    await reopened.cancel.click();
    await expect(reopened.dialog).toHaveCount(0);

    // The closed dialog has no success UI to await. After tRPC parses this
    // response, let its promise continuations and the browser paint run.
    await page.evaluate((url) => {
      const method = Object.getOwnPropertyDescriptor(Response.prototype, "json");
      if (!method || typeof method.value !== "function") throw new Error("Missing Response.json");
      const readJson = method.value as (this: Response) => Promise<object>;
      Response.prototype.json = function (this: Response) {
        const result = readJson.call(this);
        if (this.url !== url) return result;
        Object.defineProperty(Response.prototype, "json", method);
        return result.then((payload) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              window.document.documentElement.dataset.deleteReloadHandled = "true";
            });
          });
          return payload;
        });
      };
    }, reloadRequest.url());
    heldRead.release();
    await expect(page.locator("html")).toHaveAttribute("data-delete-reload-handled", "true");
    await expectUnsavedDraft(page);
    await expect(page.getByTestId("document-conflict")).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  } finally {
    await heldRead.dispose();
  }
});

test("cancelling Delete after reload drops its version and preserves a stale Save draft", async ({
  page,
  request,
}) => {
  const { client, document, newer, project } = await setupStaleDelete(page, request, "edit");
  const initial = await openLibraryDelete(page);
  await initial.remove.click();
  await expect(initial.refusal).toContainText(staleDeleteRefusal);
  await initial.reload.click();
  await expect(initial.refusal).toHaveCount(0);
  await expect(initial.rationale).toBeFocused();
  await initial.cancel.click();
  await expect(initial.dialog).toHaveCount(0);
  await expectUnsavedDraft(page);

  const reopened = await openLibraryDelete(page);
  await reopened.remove.click();
  await expect(reopened.refusal).toContainText(staleDeleteRefusal);
  await reopened.cancel.click();
  await expect(reopened.dialog).toHaveCount(0);

  await page
    .getByTestId("document-save-bar")
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect(page.getByTestId("document-conflict")).toContainText("Version conflict");
  await expectUnsavedDraft(page);
  await expect(
    client.document.get.query({ projectId: project.id, documentId: document.id }),
  ).resolves.toMatchObject({ version: newer.version, title: newer.title, body: newer.body });
});

test("Delete from the reading view deletes the version it shows after someone else saves", async ({
  page,
  request,
}) => {
  const { client, project, document, newer, readingBody } = await setupStaleDelete(
    page,
    request,
    "read",
  );
  await expect(readingBody).toHaveText(newer.body);
  await expect(page.getByTestId("document-view-title")).toHaveText(newer.title);
  const deletes = await gateCommandProcedure(page, "document.delete");
  deletes.release();
  try {
    const { remove, dialog } = await openLibraryDelete(page);
    await remove.click();
    await expect(dialog).toHaveCount(0);
    expect(deletes.calls.map(({ input }) => input.version)).toEqual([newer.version]);
  } finally {
    await deletes.dispose();
  }
  await expect(
    client.document.get.query({ projectId: project.id, documentId: document.id }),
  ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
});

test("a failed stale delete reload stays in the dialog or becomes one toast if cancelled", async ({
  page,
  request,
}) => {
  const { document } = await setupStaleDelete(page, request, "edit");
  const { remove, reload, refusal, cancel, dialog } = await openLibraryDelete(page);
  await remove.click();
  await expect(refusal).toContainText(staleDeleteRefusal);
  const failure = actionReadFailure().error.json.message;
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: failure });
  const conflict = page.getByTestId("document-conflict");
  for (const closeBeforeFailure of [false, true]) {
    const failedRead = await failNextDocumentReload(page, document.id, true);
    try {
      await reload.click();
      await failedRead.arrived;
      await expect(reload).toBeDisabled();
      await expect(remove).toBeDisabled();
      if (closeBeforeFailure) {
        await cancel.click();
        await expect(dialog).toHaveCount(0);
      }
      failedRead.release();
      if (closeBeforeFailure) {
        await expect(toast).toHaveCount(1);
        await expect(toast).toBeVisible();
        await expect(page.getByTestId("document-delete-refusal")).toHaveCount(0);
      } else {
        await expect(refusal.getByText(failure, { exact: true })).toBeVisible();
        await expect(reload).toBeEnabled();
        await expect(remove).toBeEnabled();
        await expect(toast).toHaveCount(0);
      }
      await expectUnsavedDraft(page);
      await expect(conflict).toHaveCount(0);
    } finally {
      await failedRead.dispose();
    }
  }
  const reopened = await openLibraryDelete(page);
  await expect(reopened.refusal).toHaveCount(0);
});

test("a delete rationale left blank or made of spaces still deletes the document", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, document } = await setupDocumentProject(
    page,
    request,
  );
  const deletes = capturePosts(page, "document.delete");
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  await page.getByTestId("document-actions").click();
  await page.getByTestId("document-delete").click();
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  const deleteRationale = deleteDialog.getByRole("textbox", { name: "Delete rationale" });
  await expect(deleteRationale).toBeFocused();
  await deleteRationale.pressSequentially("   ", { delay: 5 });
  await deleteRationale.press("ControlOrMeta+Enter");
  await expect(deleteDialog).toHaveCount(0, { timeout: 20_000 });
  expect(deletes).toHaveLength(1);
  await expect(
    client.document.get.query({ projectId: project.id, documentId: document.id }),
  ).rejects.toThrow();
});

test("deleting an attached Library document removes it from the Library and keeps it readable with a notice", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const { seed, client, project, projectSlug, attachmentPinnedDocument } =
    await setupDocumentFixtures(page, request);
  await page.goto(documentUrl(seed, projectSlug, attachmentPinnedDocument.seq));
  await page.getByTestId("document-actions").click();
  await page.getByTestId("document-delete").click();
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  await expect(deleteDialog).toContainText("Removes the document from the Library");
  await deleteDialog.getByRole("button", { name: "Delete document" }).click();
  await expect(deleteDialog).toHaveCount(0, { timeout: 20_000 });

  const listed = await client.document.list.query({ projectId: project.id });
  expect(listed.items.map((item) => item.id)).not.toContain(attachmentPinnedDocument.id);
  await page.goto(documentUrl(seed, projectSlug, attachmentPinnedDocument.seq));
  await expect(page.getByTestId("document-released-notice")).toHaveText(
    "Deleted from the Library. Kept while a task, proposal or Result references it.",
  );
  await expect(page.getByTestId("document-actions")).toHaveCount(0);
});

test("revision history holds a past revision without leaving the document", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug, document } = await setupDocumentProject(
    page,
    request,
  );
  const current = await client.document.get.query({
    projectId: project.id,
    documentId: document.id,
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: document.id,
    version: current.version,
    title: current.title,
    kind: current.kind,
    body: `${current.body}\n\nLive content changed.`,
    rationale: "Create a newer live revision.",
  });

  await page.goto(documentUrl(seed, projectSlug, document.seq));
  const history = page.getByTestId("document-revision-history");
  await expect(history).toBeVisible();
  const rows = history.getByTestId("document-revision-card");
  await expect(rows).toHaveCount(2);
  // Newest first, and each row says WHY that version exists.
  await expect(rows.first().getByTestId("document-revision-rationale")).toHaveText(
    "Create a newer live revision.",
  );

  // The page opens on the current revision, its row held. Holding the older
  // row swaps the reading column for it without moving the URL; clicking a
  // held row keeps it held, and Edit is the way into the editor.
  await expect(page.getByTestId("document-revision-view")).toBeVisible();
  await expect(rows.first()).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Historical revision")).toHaveCount(0);
  const older = rows.last();
  await older.click();
  await expect(older).toHaveAttribute("aria-pressed", "true");
  await expect(rows.first()).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Historical revision")).toBeVisible();
  await expect(page.getByTestId("document-page")).not.toContainText("Live content changed.");
  await expect(page).toHaveURL(new RegExp(`/documents/doc_${String(document.seq)}$`));
  await older.click();
  await expect(older).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("document-edit").click();
  await expect(page.getByTestId("document-editor")).toBeVisible();
  await expect(older).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("document-page")).toContainText("Live content changed.");

  // Paste into both fields and pick a row in one task, ahead of the fields'
  // debounced change callbacks: the draft still comes back with the pasted text.
  const { body, rationale } = documentDraftFields(page);
  await expect(body).toBeVisible();
  await expect(rationale).toHaveText("User update");
  await page.evaluate(() => {
    const paste = (label: string, text: string) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      window.document
        .querySelector(`[data-testid="document-editor"] [aria-label="${label}"]`)
        ?.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
    };
    paste("Document body", "Pasted last.");
    paste("Save rationale", "Pasted reason.");
    const cards = window.document.querySelectorAll<HTMLElement>(
      '[data-testid="document-revision-card"]',
    );
    cards[cards.length - 1]?.click();
  });
  await expect(older).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("document-editor")).toHaveCount(0);
  await page.getByTestId("document-edit").click();
  await expect(body).toContainText("Pasted last.");
  await expect(body).toContainText("Live content changed.");
  await expect(rationale).toContainText("Pasted reason.");
});

test("exact document revision route preserves the snapshot as one body", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug, task, document } = await setupDocumentProject(
    page,
    request,
  );
  const revisionId = document.revisionId;
  await client.document.attach.mutate({
    projectId: project.id,
    documentId: document.id,
    taskId: task.id,
    revisionId,
    role: "reference",
    agentAccess: "read",
  });
  const current = await client.document.get.query({
    projectId: project.id,
    documentId: document.id,
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: document.id,
    version: current.version,
    title: current.title,
    kind: current.kind,
    body: `${current.body}\n\nLive content changed.`,
    rationale: "Create a newer live revision.",
  });

  // The revision URL is the document page with that revision held: the same
  // column, the same metadata panel, and the acting task carried through.
  await page.goto(
    `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(document.seq)}/revisions/${revisionId}?actingTaskId=${encodeURIComponent(task.id)}`,
  );
  await expect(page.getByTestId("document-revision-page")).toContainText("Historical content.");
  await expect(page.getByTestId("document-revision-page")).not.toContainText(
    "Live content changed.",
  );
  await expect(page.getByTestId("document-meta-panel")).toBeVisible();
  // The body renders once, as the document it was: its heading is prose, not
  // an anchor, and there is no list of sections to jump between.
  const body = page.getByTestId("document-revision-body");
  await expect(body.getByRole("heading", { name: "Stable section" })).toBeVisible();
  await expect(body).toContainText("Historical content.");
  await expect(page.locator('[id^="section-"]')).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Revision sections" })).toHaveCount(0);
});

test("new document page creates a Library document and lands on it", async ({ page, request }) => {
  const { seed, projectSlug } = await setupDocumentProject(page, request);

  // The Docs pane's own create control, pinned under the list: with one
  // project it links straight to that project's new-document page.
  await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
  await switchSidebarMode(page, "docs");
  const pane = page.getByTestId("sidebar-docs-pane");
  await expect(pane.getByText("Project handbook")).toBeVisible();
  await pane.getByTestId("sidebar-docs-new").click();
  await expect(page).toHaveURL(new RegExp(`/${projectSlug}/documents/new$`));

  // A fresh request must load the route too, rather than relying on the client
  // navigation above to leave enough state behind for the page to render.
  await page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/new`);
  const create = page.getByTestId("document-create-page");
  await expect(create).toBeVisible();

  // Nothing exists yet: the title field in the heading is empty behind its
  // placeholder, the rationale opens on the first-revision default, and the
  // metadata panel — placement, revisions, retention — has nothing true to
  // report.
  const titleField = create.getByLabel("Document title");
  await expect(titleField).toHaveValue("");
  await expect(titleField).toHaveAttribute("placeholder", "Untitled document");
  await expect(create.getByLabel("Save rationale")).toHaveText("Initial");
  await expect(page.getByTestId("document-meta-panel")).toHaveCount(0);

  await page.getByLabel("Document title").fill("Migration runbook");
  // The select offers the project's own vocabulary — the two reserved kinds
  // plus the four this fixture defined — and nothing else.
  await expect(page.getByLabel("Document kind").locator("option")).toHaveText([
    "brief",
    "canvas",
    "general",
    "notes",
    "product-spec",
    "tech-spec",
  ]);
  await page.getByLabel("Document kind").selectOption("tech-spec");
  await page.getByTestId("document-create-save").click();

  // Save is the first and only write: it lands on the created document, whose
  // own URL replaces the draft's so Back does not return to an empty form.
  await expect(page).toHaveURL(/\/documents\/doc_\d+$/);
  // It opens read-only on its first revision; Edit reaches the editor.
  await expect(page.getByTestId("document-view-title")).toHaveText("Migration runbook");
  await expect(page.getByTestId("document-meta-panel")).toBeVisible();
  await page.getByTestId("document-edit").click();
  await expect(page.getByLabel("Document title")).toHaveValue("Migration runbook");
  // The saved document opens on the update default, and the Docs pane — which
  // had nothing to list a moment ago — now lists it without a reload.
  await expect(page.getByLabel("Save rationale")).toHaveText("User update");
  // The kind picked before saving is the kind that was saved — the select was
  // the only place it was ever stated.
  await expect(page.getByLabel("Document kind")).toHaveValue("tech-spec");
  await expect(pane.getByText("Migration runbook")).toBeVisible();
});

test("document drawer Save: the button and Mod-Enter close the drawer, and a failed save keeps it with the draft", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { client, project, projectSlug, document, suffix } = await setupDocumentProject(
    page,
    request,
  );
  const host = await client.task.create.mutate({
    projectId: project.id,
    slug: `drawer-save-${suffix}`,
    title: "Edit the handbook from a task",
    content: `Read [the handbook](unc://${projectSlug}/document/${String(document.seq)}).`,
    deliverable: "answer",
    requirePlanApproval: false,
  });
  const updates = capturePosts(page, "document.update");
  const drawer = page.getByTestId("document-drawer");
  const openEditor = async () => {
    await gotoResolved(page, `/api/go/task/${host.id}`);
    const expand = page.getByRole("button", { name: "Expand description" });
    if (await expand.isVisible()) await expand.click();
    await page.getByRole("link", { name: "the handbook", exact: true }).click();
    await expect(drawer).toBeVisible({ timeout: 20_000 });
    await drawer.getByTestId("document-edit").click();
    const body = drawer.getByRole("textbox", { name: "Document body" });
    await expect(body).toBeVisible();
    return { body, rationale: drawer.getByRole("textbox", { name: "Save rationale" }) };
  };
  const version = async () =>
    (await client.document.get.query({ projectId: project.id, documentId: document.id })).version;
  const start = await version();

  // The button.
  let { body, rationale } = await openEditor();
  await expect(rationale).toHaveAttribute("aria-required", "true");
  await body.focus();
  await body.press("ControlOrMeta+End");
  await body.pressSequentially(" Saved by the button.", { delay: 5 });
  await rationale.fill("Button save");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(version).toBe(start + 1);
  expect(updates).toHaveLength(1);
  expect(updates[0]).toContain("Button save");

  // Mod-Enter in the rationale, straight after typing it.
  ({ body, rationale } = await openEditor());
  await body.focus();
  await body.press("ControlOrMeta+End");
  await body.pressSequentially(" Saved by the keyboard.", { delay: 5 });
  await rationale.fill("");
  await rationale.pressSequentially("Keyboard save", { delay: 5 });
  await rationale.press("ControlOrMeta+Enter");
  await expect(drawer).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(version).toBe(start + 2);
  expect(updates).toHaveLength(2);
  expect(updates[1]).toContain("Keyboard save");
  expect(updates[1]).toContain("Saved by the keyboard.");

  // A failed save keeps the drawer, the body draft and the rationale.
  ({ body, rationale } = await openEditor());
  await body.focus();
  await body.press("ControlOrMeta+End");
  await body.pressSequentially(" Kept through a failure.", { delay: 5 });
  await rationale.fill("Retry save");
  await failNext(page, "document.update");
  await rationale.press("ControlOrMeta+Enter");
  await expect.poll(() => updates.length).toBe(3);
  await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeEnabled({
    timeout: 20_000,
  });
  await expect(drawer).toBeVisible();
  const details = drawer.getByRole("button", { name: /^Details/ });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(drawer.getByTestId("document-save-refusal")).toContainText(
    "Couldn't complete the request. Please try again shortly.",
  );
  await expect(drawer.getByTestId("document-save-refusal")).toBeVisible();
  await expect(drawer.getByTestId("document-mutation-refusal")).toHaveCount(0);
  await expect(body).toContainText("Kept through a failure.");
  await expect(rationale).toHaveText("Retry save");
  expect(await version()).toBe(start + 2);
  await unroute(page, "**/api/trpc/**");

  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(version).toBe(start + 3);
  const saved = await client.document.get.query({
    projectId: project.id,
    documentId: document.id,
  });
  expect(saved.body).toContain("Kept through a failure.");
});

test("long document: Save stays in view on the page and in the drawer, and the drawer's actions menu and Delete dialog work by keyboard", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { client, seed, project, projectSlug, document, suffix } = await setupDocumentProject(
    page,
    request,
  );
  const longBody = Array.from(
    { length: 80 },
    (_, index) =>
      `## Section ${String(index + 1)}\n\nParagraph ${String(index + 1)} of the handbook.`,
  ).join("\n\n");
  const current = await client.document.get.query({
    projectId: project.id,
    documentId: document.id,
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: document.id,
    version: current.version,
    title: current.title,
    kind: current.kind,
    body: longBody,
    rationale: "Make the handbook long.",
  });
  const save = (scope: Page | ReturnType<Page["getByTestId"]>) =>
    scope.getByRole("button", { name: "Save", exact: true });

  // The page: the Save row sits under the scroller, not after the body.
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  await page.getByTestId("document-edit").click();
  await expect(page.getByRole("textbox", { name: "Document body" })).toContainText("Section 80");
  await expect(save(page)).toBeInViewport();
  await expect(page.getByRole("textbox", { name: "Save rationale" })).toBeInViewport();

  // The drawer: the editor body scrolls, the Save row does not move.
  const host = await client.task.create.mutate({
    projectId: project.id,
    slug: `drawer-long-${suffix}`,
    title: "Read the long handbook",
    content: `Read [the handbook](unc://${projectSlug}/document/${String(document.seq)}).`,
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await gotoResolved(page, `/api/go/task/${host.id}`);
  const expand = page.getByRole("button", { name: "Expand description" });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole("link", { name: "the handbook", exact: true }).click();
  const drawer = page.getByTestId("document-drawer");
  await expect(drawer).toBeVisible({ timeout: 20_000 });
  await drawer.getByTestId("document-edit").click();
  const scroller = drawer.getByTestId("document-editor-body");
  await expect(drawer.getByRole("textbox", { name: "Document body" })).toContainText("Section 80");
  await expect(save(drawer)).toBeInViewport();
  expect(await scroller.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
    true,
  );
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(save(drawer)).toBeInViewport();
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();

  // The actions menu and the Delete dialog, keyboard only, inside the drawer's
  // focus trap: the menu opens and moves by keys, and typed rationale text
  // lands in the dialog rather than being pulled back into the drawer.
  const deletes = capturePosts(page, "document.delete");
  await drawer.getByTestId("document-actions").focus();
  await page.keyboard.press("Enter");
  const deleteItem = page.getByTestId("document-delete");
  await expect(deleteItem).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(deleteItem).toBeFocused();
  await page.keyboard.press("Enter");
  const deleteDialog = page.getByRole("alertdialog", { name: /Delete doc_/ });
  const deleteRationale = deleteDialog.getByRole("textbox", { name: "Delete rationale" });
  await expect(deleteRationale).toBeFocused();
  await page.keyboard.type("Typed inside the drawer.");
  await expect(deleteRationale).toHaveText("Typed inside the drawer.");
  await expect(page.getByTestId("document-delete")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Enter");
  // The host task's brief link attaches the document, which pins it: the
  // delete removes it from the Library and the attachment keeps it readable.
  await expect(deleteDialog).toHaveCount(0, { timeout: 20_000 });
  expect(deletes).toHaveLength(1);
  expect(deletes[0]).toContain("Typed inside the drawer.");
  await expect(
    client.document.get.query({ projectId: project.id, documentId: document.id }),
  ).resolves.toMatchObject({ released: { rationale: "Typed inside the drawer." } });
});

test("section strip: no strip for one heading; page, drawer and editor navigate the h2 sections under a lone h1", async ({
  page,
  request,
  browser,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1400, height: 800 });
  const { client, seed, project, projectSlug, document, suffix } = await setupDocumentProject(
    page,
    request,
  );
  const tickNames = (strip: ReturnType<Page["getByTestId"]>) =>
    strip
      .locator("div > button")
      .evaluateAll((ticks) => ticks.map((tick) => tick.getAttribute("aria-label")));
  /** Two frames: the strip reads headings in a frame after the body renders. */
  const frames = (target: Page = page) =>
    target.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
  /** Whether the card paints over whatever sits under its centre. */
  const cardOnTop = (card: ReturnType<Page["getByTestId"]>) =>
    card.evaluate((el) => {
      const box = el.getBoundingClientRect();
      // The card ignores the pointer; hit-test it as if it did not.
      (el as HTMLElement).style.pointerEvents = "auto";
      const hit = window.document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      (el as HTMLElement).style.pointerEvents = "";
      return el.contains(hit);
    });

  // The fixture's single `## Stable section` is nothing to navigate between.
  await page.goto(documentUrl(seed, projectSlug, document.seq));
  await expect(page.getByTestId("document-revision-body")).toContainText("Historical content.");
  await frames();
  await frames();
  await expect(page.getByTestId("document-section-strip")).toHaveCount(0);

  const filler = (word: string) =>
    Array.from(
      { length: 24 },
      (_, index) => `Paragraph ${String(index + 1)} about ${word} keeps the section long.`,
    ).join("\n\n");
  const current = await client.document.get.query({
    projectId: project.id,
    documentId: document.id,
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: document.id,
    version: current.version,
    title: current.title,
    kind: current.kind,
    body: [
      "# Handbook",
      "## Alpha",
      "### Alpha one",
      filler("alpha one"),
      "### Alpha two",
      filler("alpha two"),
      "## Beta",
      filler("beta"),
      "## Gamma",
      filler("gamma"),
    ].join("\n\n"),
    rationale: "Give the handbook sections.",
  });

  // The page: the lone h1 is a title, the h2 headings are the sections.
  await page.reload();
  const strip = page.getByTestId("document-section-strip");
  const tick = (name: string) => strip.getByRole("button", { name, exact: true });
  await expect
    .poll(() => tickNames(strip), { timeout: 20_000 })
    .toEqual(["Alpha", "Beta", "Gamma"]);
  // Visible without a hover once the body settles.
  await expect(strip).toHaveCSS("opacity", "1");
  const card = page.getByTestId("document-section-card");
  await tick("Alpha").hover();
  await expect(card).toContainText("Alpha");
  await expect(card).toContainText("Alpha one · Alpha two");
  expect(await cardOnTop(card)).toBe(true);

  const scroller = page
    .getByTestId("document-revision-view")
    .locator('[data-slot="scroll-area-viewport"]')
    .first();
  /** A heading's distance below the scroller's top edge. */
  const headingTop = (name: string) =>
    page
      .getByTestId("document-revision-body")
      .getByRole("heading", { name, exact: true })
      .evaluate((heading) => {
        const viewport = heading.closest('[data-slot="scroll-area-viewport"]');
        if (!viewport) throw new Error("heading outside the scroller");
        return heading.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      });
  // A jump lands the heading 16px under the scroller's top edge.
  await tick("Gamma").click();
  await expect.poll(() => headingTop("Gamma")).toBeCloseTo(16, -1);
  await expect(tick("Gamma")).toHaveAttribute("aria-current", "location");

  // A wheel over the body is a hand scroll: the held tick lets go and the
  // reading position decides.
  const bodyBox = await page.getByTestId("document-revision-body").boundingBox();
  if (!bodyBox) throw new Error("document body has no box");
  await page.mouse.move(bodyBox.x + bodyBox.width / 2, 500);
  await page.mouse.wheel(0, (await headingTop("Beta")) - 60);
  await expect
    .poll(async () => {
      const top = await headingTop("Beta");
      return top > 0 && top < 200;
    })
    .toBe(true);
  await expect(tick("Beta")).toHaveAttribute("aria-current", "location");

  // Dragging the scrollbar's thumb is a hand scroll too.
  await tick("Gamma").click();
  await expect.poll(() => headingTop("Gamma")).toBeCloseTo(16, -1);
  const thumb = scroller
    .locator("xpath=..")
    .locator(':scope > [data-slot="scroll-area-scrollbar"] > [data-slot="scroll-area-thumb"]');
  const thumbBox = await thumb.boundingBox();
  const scrollerBox = await scroller.boundingBox();
  if (!thumbBox || !scrollerBox) throw new Error("scrollbar thumb has no box");
  await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(thumbBox.x + thumbBox.width / 2, scrollerBox.y - 40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => scroller.evaluate((root) => root.scrollTop)).toBeLessThanOrEqual(8);
  await expect(tick("Alpha")).toHaveAttribute("aria-current", "location");

  // Keyboard focus shows a tick's card too.
  await tick("Beta").focus();
  await expect(card).toContainText("Beta");

  await strip.getByRole("button", { name: "Scroll to bottom", exact: true }).click();
  await expect
    .poll(() => scroller.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop))
    .toBeLessThanOrEqual(8);
  await expect(tick("Gamma")).toHaveAttribute("aria-current", "location");
  await strip.getByRole("button", { name: "Scroll to top", exact: true }).click();
  await expect.poll(() => scroller.evaluate((root) => root.scrollTop)).toBeLessThanOrEqual(8);
  await expect(tick("Alpha")).toHaveAttribute("aria-current", "location");

  // The drawer reads the same body.
  const host = await client.task.create.mutate({
    projectId: project.id,
    slug: `section-strip-${suffix}`,
    title: "Read the sectioned handbook",
    content: `Read [the handbook](unc://${projectSlug}/document/${String(document.seq)}).`,
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await gotoResolved(page, `/api/go/task/${host.id}`);
  const expand = page.getByRole("button", { name: "Expand description" });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole("link", { name: "the handbook", exact: true }).click();
  const drawer = page.getByTestId("document-drawer");
  await expect(drawer).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(() => tickNames(drawer.getByTestId("document-section-strip")), { timeout: 20_000 })
    .toEqual(["Alpha", "Beta", "Gamma"]);

  // The editor: same sections, and a heading typed into the draft joins them.
  // Its body is a native scroller, and headless Chromium hides native bars
  // unless launched otherwise: a press on a real one is part of the test.
  const { launchOptions, channel, baseURL } = test.info().project.use;
  const nativeBars = await browser.browserType().launch({
    ...launchOptions,
    channel,
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  try {
    const editorContext = await nativeBars.newContext({
      baseURL,
      viewport: { width: 1400, height: 800 },
      storageState: await page.context().storageState(),
    });
    const editorPage = await editorContext.newPage();
    await editorPage.goto(documentUrl(seed, projectSlug, document.seq));
    await editorPage.getByTestId("document-edit").click();
    const editStrip = editorPage
      .getByTestId("document-editor")
      .getByTestId("document-section-strip");
    await expect
      .poll(() => tickNames(editStrip), { timeout: 20_000 })
      .toEqual(["Alpha", "Beta", "Gamma"]);
    await editStrip.getByRole("button", { name: "Beta", exact: true }).click();
    await expect
      .poll(() =>
        editorPage
          .getByTestId("document-body")
          .getByRole("heading", { name: "Beta", exact: true })
          .evaluate((heading) => {
            const editorScroller = heading.closest('[data-testid="document-editor-body"]');
            if (!editorScroller) throw new Error("heading outside the editor scroller");
            return heading.getBoundingClientRect().top - editorScroller.getBoundingClientRect().top;
          }),
      )
      .toBeCloseTo(16, -1);
    await editorPage
      .getByTestId("document-body")
      .getByRole("heading", { name: "Gamma", exact: true })
      .click();
    await editorPage.keyboard.press("ControlOrMeta+End");
    await editorPage.keyboard.press("Enter");
    await editorPage.keyboard.type("## Delta");
    await editorPage.keyboard.press("Enter");
    await editorPage.keyboard.type("## Epsilon");
    await expect
      .poll(() => tickNames(editStrip))
      .toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]);

    // Delta cannot reach the top, so the jump ends at the bottom, where the
    // reading position alone would light the last section: Delta lit means held.
    const editTick = (name: string) => editStrip.getByRole("button", { name, exact: true });
    await editTick("Delta").click();
    await expect(editTick("Delta")).toHaveAttribute("aria-current", "location");
    const editorBody = editorPage.getByTestId("document-editor-body");
    const editorBox = await editorBody.boundingBox();
    if (!editorBox) throw new Error("editor body has no box");
    // A click in the scroller's own padding moves nothing: Delta stays held.
    await editorPage.mouse.click(editorBox.x + 6, editorBox.y + editorBox.height / 2);
    await frames(editorPage);
    await frames(editorPage);
    await expect(editTick("Delta")).toHaveAttribute("aria-current", "location");
    // A click on the native bar's track pages the editor up, and Chromium
    // starts that scroll only after the press ends: still a hand scroll.
    expect(
      await editorBody.evaluate((root: HTMLElement) => root.offsetWidth - root.clientWidth),
    ).toBeGreaterThan(0);
    await editorPage.mouse.click(editorBox.x + editorBox.width - 6, editorBox.y + 40);
    await expect(editTick("Delta")).not.toHaveAttribute("aria-current", "location");
  } finally {
    await nativeBars.close();
  }
});
