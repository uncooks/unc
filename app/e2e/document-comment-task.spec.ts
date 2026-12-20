import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { openProjectSettings } from "./helpers/sidebar";

const UI_TIMEOUT = 20_000;

/** A long single-line paragraph, so one horizontal drag selects a real region. */
const SELECTABLE = "Rotate the signing keys every quarter and record each rotation in the ledger.";

/**
 * Drag across a live paragraph and write directly into its anchored editor.
 */
async function commentOnParagraph(page: Page, scope: Page | Locator, body: string): Promise<void> {
  const paragraph = scope
    .getByTestId("document-revision-body")
    .locator(".md-prose p", { hasText: "Rotate the signing keys" })
    .first();
  await expect(paragraph).toBeVisible({ timeout: UI_TIMEOUT });
  // A drawer slides in: measure once the paragraph has stopped moving. Each
  // check compares positions two frames apart, since two reads inside one
  // frame match even mid-slide.
  await expect
    .poll(() =>
      paragraph.evaluate(async (element) => {
        const frame = () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        const before = element.getBoundingClientRect();
        await frame();
        await frame();
        const after = element.getBoundingClientRect();
        return before.x === after.x && before.y === after.y;
      }),
    )
    .toBe(true);
  const box = await paragraph.boundingBox();
  if (!box) throw new Error("the document paragraph has no bounding box");
  const midY = box.y + box.height / 2;
  await page.mouse.move(box.x + 6, midY);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.35, midY, { steps: 8 });
  await page.mouse.move(box.x + box.width * 0.6, midY, { steps: 8 });
  await page.mouse.up();
  // Selecting only offers the chip; pressing it opens the anchored editor.
  await scope.getByTestId("plan-selection-comment").click({ timeout: UI_TIMEOUT });

  const input = scope.getByRole("textbox", { name: "What should change?" });
  await expect(input).toBeFocused({ timeout: UI_TIMEOUT });
  await input.fill(body);
  await input.press("Escape");
  await expect(scope.getByTestId("anchored-comment-popover")).toHaveCount(0);
  const pin = scope.locator("[data-comment-rail-pin]");
  await expect(pin).toHaveCount(1);
  // The rail has its own lane: the marker ends clear of the text it points at.
  const clearance = await pin.evaluate((node) => {
    for (const [name, value] of CSS.highlights) {
      if (name.endsWith("-hover") || name.endsWith("-active")) continue;
      for (const range of value) {
        const text = (range as Range).getClientRects()[0];
        if (text) return text.left - node.getBoundingClientRect().right;
      }
    }
    throw new Error("missing highlight");
  });
  expect(clearance).toBeGreaterThanOrEqual(4);
}

/** A signed-in user with a project and a workflow the quick-create form can use. */
async function seedProject(page: Page, request: APIRequestContext) {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const suffix = `${String(Date.now()).slice(-7)}${crypto.randomUUID().replaceAll("-", "").slice(0, 5)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-doc-comments-${suffix}@example.com`,
    password: "password12345",
    handle: `pw-doc-comments-${suffix}`,
    organizationHandle: `doc-comments-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookieHeader = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL, cookieHeader);
  const projectSlug = `doc-comments-${suffix}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: projectSlug,
  });
  if (!project) throw new Error("failed to create project");
  const coordinator = await client.role.create.mutate({
    projectId: project.id,
    name: "doc-comments-coordinator",
    description: "Document comments fixture",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "claude" },
  });
  if (!coordinator) throw new Error("failed to create role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "doc-comments-workflow",
    coordinatorRoleId: coordinator.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("failed to create workflow");
  return { seed, client, project, projectSlug, workflow, coordinator };
}

test("comments on a document revision become a task with the revision attached", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Key rotation runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}\n\nA paragraph nobody comments on.`,
    rationale: "Create the comment fixture.",
  });
  const commented = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });

  await page.goto(
    `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(created.seq)}`,
  );

  // The page opens on the current revision, read-only, with Edit on the right.
  await expect(page.getByTestId("document-view-title")).toHaveText("Key rotation runbook", {
    timeout: UI_TIMEOUT,
  });
  await expect(page.getByTestId("document-edit")).toBeVisible();
  await expect(page.getByTestId("document-editor")).toHaveCount(0);
  await expect(page.getByText("Historical revision")).toHaveCount(0);

  await commentOnParagraph(page, page, "Name the ledger this means.");
  await page
    .getByRole("textbox", { name: "General comment", exact: true })
    .fill("Include an audit checklist.");

  // A live write after the first comment must not swap the commented body out.
  await client.document.update.mutate({
    projectId: project.id,
    documentId: created.id,
    version: commented.version,
    title: commented.title,
    kind: commented.kind,
    body: `${commented.body}\n\nA newer live paragraph.`,
    rationale: "Write a newer revision while comments are open.",
  });
  await expect(
    page.getByTestId("document-revision-history").getByTestId("document-revision-card"),
  ).toHaveCount(2, { timeout: UI_TIMEOUT });
  await expect(page.getByText("Historical revision")).toBeVisible();
  await expect(page.getByTestId("document-revision-body")).not.toContainText(
    "A newer live paragraph.",
  );
  await expect(page.getByRole("button", { name: "1 comment", exact: true })).toBeVisible();
  await expect(page.getByTestId("region-comment-list")).toHaveCount(0);

  await page.getByTestId("document-comments-create-task").click();
  const dialog = page.getByTestId("document-comments-task-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Manager", exact: true })).toHaveCount(0);
  const brief = dialog.locator(".ProseMirror");
  await expect(brief).toContainText("Comments on");
  await expect(brief).toContainText("Name the ledger this means.");
  await expect(brief).toContainText("General: Include an audit checklist.");
  const anchoredParagraph = brief.locator("p").filter({ hasText: "Name the ledger this means." });
  const generalParagraph = brief
    .locator("p")
    .filter({ hasText: "General: Include an audit checklist." });
  await expect(anchoredParagraph).toHaveCount(1);
  await expect(anchoredParagraph).not.toContainText("General:");
  await expect(generalParagraph).toHaveCount(1);
  // The caret sits in an empty paragraph above the comments: typing lands first.
  await expect(brief.locator("p").first()).toHaveText("");
  await page.keyboard.type("Clarify the rotation ledger");
  await expect(brief.locator("p").first()).toHaveText("Clarify the rotation ledger");

  await dialog.getByRole("button", { name: "Create & open" }).click();
  await page.waitForURL(/\/[^/]+\/[^/]+\/\d+$/, { timeout: UI_TIMEOUT });
  const taskNumber = Number(/\/(\d+)$/.exec(page.url())?.[1] ?? "");
  const tasks = await client.task.list.query({ projectId: project.id });
  const taskId = tasks.find((task) => task.number === taskNumber)?.id;
  if (!taskId) throw new Error("created task not found");
  const task = await client.task.get.query({ projectId: project.id, id: taskId });
  const text = `${task?.brief ?? ""}${task?.content ?? ""}`;
  expect(text.indexOf("Clarify the rotation ledger")).toBe(0);
  expect(text).toContain("Name the ledger this means.");
  expect(text).toContain("\n\nGeneral: Include an audit checklist.");
  expect(text).toContain(commented.resultRef);

  const attached = await client.document.list.query({
    projectId: project.id,
    taskId,
    actingTaskId: taskId,
  });
  const attachment = attached.items.find((item) => item.id === created.id)?.attachment;
  expect(attachment?.consumedRevisionId).toBe(commented.revision.id);
});

test("a long document title truncates in the create-task dialog instead of widening it", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const title =
    "Key rotation runbook for every production signing key, its quarterly ledger and the audit trail";
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title,
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the long-title fixture.",
  });
  await page.goto(
    `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(created.seq)}`,
  );
  await expect(page.getByTestId("document-view-title")).toHaveText(title, {
    timeout: UI_TIMEOUT,
  });
  await commentOnParagraph(page, page, "Name the ledger this means.");
  await page.getByTestId("document-comments-create-task").click();
  const dialog = page.getByTestId("document-comments-task-dialog");
  const brief = dialog.locator(".ProseMirror");
  await expect(brief).toContainText("Name the ledger this means.");
  await expect(brief.locator(".md-ref").first()).toBeVisible();
  // The popup's entry animation scales its visual bounds, but not CSS padding.
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  // The title's ref pill truncates; the brief, Type row and actions all stay
  // inside the dialog's content box.
  const fit = await dialog.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const right = box.right - parseFloat(getComputedStyle(element).paddingRight);
    const ends = (selector: string) => {
      const target = element.querySelector(selector);
      if (!target) throw new Error(`missing ${selector}`);
      return target.getBoundingClientRect().right;
    };
    const button = (name: string) => {
      const target = [...element.querySelectorAll("button")].find(
        (candidate) => candidate.textContent.trim() === name,
      );
      if (!target) throw new Error(`missing ${name}`);
      return target.getBoundingClientRect().right;
    };
    return {
      overflow: element.scrollWidth - element.clientWidth,
      right,
      brief: ends(".milkdown-wrap"),
      pill: ends(".ProseMirror .md-ref"),
      type: button("Other"),
      action: button("Create & open"),
    };
  });
  expect(fit.overflow).toBeLessThanOrEqual(0);
  for (const edge of [fit.brief, fit.pill, fit.type, fit.action])
    expect(edge).toBeLessThanOrEqual(fit.right + 0.5);
});

test("comments made in the document drawer become a task from inside the drawer", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Drawer runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the drawer comment fixture.",
  });
  const commented = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });
  const documentRef = commented.resultRef.replace(/-\d+$/, "");
  const host = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Index",
    kind: "general",
    body: `See ${documentRef} for the rotation steps.`,
    rationale: "Link the drawer fixture.",
  });

  await page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(host.seq)}`);
  await page
    .getByTestId("document-revision-body")
    .locator(`a[href="${documentRef}"]`)
    .click({ timeout: UI_TIMEOUT });
  const drawer = page.getByTestId("document-drawer");
  await expect(drawer.getByTestId("document-view-title")).toHaveText("Drawer runbook", {
    timeout: UI_TIMEOUT,
  });

  await commentOnParagraph(page, drawer, "Say which ledger.");
  await drawer.getByTestId("document-comments-create-task").click();
  // The dialog portals over the whole page: an outside click closes only the
  // dialog, and the drawer keeps its comments.
  const dialog = page.getByTestId("document-comments-task-dialog");
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 300);
  await expect(dialog).toBeHidden();
  await expect(drawer).toBeVisible();
  await drawer.getByTestId("document-comments-create-task").click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Manager", exact: true })).toHaveCount(0);
  const brief = dialog.locator(".ProseMirror");
  await expect(brief).toContainText("Say which ledger.");
  await expect(brief.locator("p").first()).toHaveText("");
  await page.keyboard.type("Pick the ledger");
  await expect(brief.locator("p").first()).toHaveText("Pick the ledger");

  await dialog.getByRole("button", { name: "Create & open" }).click();
  await page.waitForURL(/\/[^/]+\/[^/]+\/\d+$/, { timeout: UI_TIMEOUT });
  // The drawer closes with the navigation, so the task is usable at once.
  await expect(drawer).toHaveCount(0);
  const taskNumber = Number(/\/(\d+)$/.exec(page.url())?.[1] ?? "");
  const tasks = await client.task.list.query({ projectId: project.id });
  const taskId = tasks.find((task) => task.number === taskNumber)?.id;
  if (!taskId) throw new Error("created task not found");
  const task = await client.task.get.query({ projectId: project.id, id: taskId });
  expect(`${task?.brief ?? ""}${task?.content ?? ""}`.indexOf("Pick the ledger")).toBe(0);
  const attached = await client.document.list.query({
    projectId: project.id,
    taskId,
    actingTaskId: taskId,
  });
  const attachment = attached.items.find((item) => item.id === created.id)?.attachment;
  expect(attachment?.consumedRevisionId).toBe(commented.revision.id);
});

test("an exact revision ref opens the shared revision view, turns historical live, and comments on that revision", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Exact runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the exact-revision comment fixture.",
  });
  const commented = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });
  const host = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Exact index",
    kind: "general",
    body: `See ${commented.resultRef} for the rotation steps.`,
    rationale: "Link the exact revision.",
  });

  await page.goto(`/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(host.seq)}`);
  await page
    .getByTestId("document-revision-body")
    .locator(`a[href="${commented.resultRef}"]`)
    .click({ timeout: UI_TIMEOUT });
  const drawer = page.getByTestId("document-drawer");
  // The shared view the document page renders.
  await expect(drawer.getByTestId("document-revision-view")).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(drawer.getByTestId("document-view-title")).toHaveText("Exact runbook");
  const historical = drawer.getByText("Historical revision", { exact: true });
  // Still the head: nothing to badge.
  await expect(historical).toHaveCount(0);

  await commentOnParagraph(page, drawer, "Say which ledger.");

  // Another writer moves the document on while the revision read is failing.
  // The failed refresh keeps the loaded body and the drafted comment mounted.
  let failedReads = 0;
  const revisionRead = /\/api\/trpc\/[^?]*document\.revision(?!s)/;
  await page.route(revisionRead, async (route) => {
    failedReads += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  });
  await client.document.update.mutate({
    projectId: project.id,
    documentId: created.id,
    version: commented.revision.version,
    title: "Exact runbook",
    kind: "general",
    body: "## Keys\n\nRotation moved to the vault.",
    rationale: "Advance the head under the open drawer.",
  });
  // The first attempt and its three retries all fail: the view stays, with
  // the draft, and offers a Retry for the refresh.
  const refreshError = drawer.getByTestId("document-revision-refresh-error");
  await expect(refreshError).toBeVisible({ timeout: UI_TIMEOUT });
  expect(failedReads).toBeGreaterThanOrEqual(4);
  await expect(drawer.getByTestId("unc-ref-error")).toHaveCount(0);
  await expect(drawer.locator("[data-comment-rail-pin]")).toHaveCount(1);
  await page.unroute(revisionRead);

  // Retry refreshes successfully: the drawer learns it now shows a historical
  // revision, still with the exact body and the draft.
  await refreshError.getByRole("button", { name: "Retry" }).click();
  await expect(historical).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(refreshError).toHaveCount(0);
  await expect(drawer.getByTestId("document-revision-body")).toContainText(SELECTABLE);
  await expect(drawer.locator("[data-comment-rail-pin]")).toHaveCount(1);

  await drawer.getByTestId("document-comments-create-task").click();
  // A dialog over a drawer portals to the body.
  const dialog = page.getByTestId("document-comments-task-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".ProseMirror")).toContainText("Say which ledger.");
  await dialog.getByRole("button", { name: "Create & open" }).click();
  await page.waitForURL(/\/[^/]+\/[^/]+\/\d+$/, { timeout: UI_TIMEOUT });
  // The drawer closes with the navigation, so the task is usable at once.
  await expect(drawer).toHaveCount(0);
  const taskNumber = Number(/\/(\d+)$/.exec(page.url())?.[1] ?? "");
  const tasks = await client.task.list.query({ projectId: project.id });
  const taskId = tasks.find((task) => task.number === taskNumber)?.id;
  if (!taskId) throw new Error("created task not found");
  const attached = await client.document.list.query({
    projectId: project.id,
    taskId,
    actingTaskId: taskId,
  });
  // The task consumed the revision the comments were made on, not the new head.
  const attachment = attached.items.find((item) => item.id === created.id)?.attachment;
  expect(attachment?.consumedRevisionId).toBe(commented.revision.id);
});

/** Writes a general note in the top document drawer and leaves through Create & open. */
async function createAndOpenFromDrawer(page: Page, note: string): Promise<void> {
  const drawer = page.getByTestId("document-drawer");
  await expect(drawer.getByTestId("document-revision-view")).toBeVisible({ timeout: UI_TIMEOUT });
  await drawer.getByRole("textbox", { name: "General comment", exact: true }).fill(note);
  await drawer.getByTestId("document-comments-create-task").click();
  // A dialog over a drawer portals to the body.
  const dialog = page.getByTestId("document-comments-task-dialog");
  await expect(dialog).toBeVisible();
  const before = page.url();
  await dialog.getByRole("button", { name: "Create & open" }).click();
  await expect.poll(() => page.url(), { timeout: UI_TIMEOUT }).not.toBe(before);
}

test("Create & open leaves no drawer over the new task: URL-opened Plan and Memory preview origins", async ({
  page,
  request,
}) => {
  const { client, project, workflow } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Origin runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the drawer-origin fixture.",
  });
  const revision = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });
  const drawers = page.locator('[data-slot="drawer-content"]');

  // A Plan opened from the URL (`?planId=`), then an exact ref inside it.
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `drawer-origin-${crypto.randomUUID().slice(0, 8)}`,
    title: "Drawer origin host",
    content: "Host",
    requirePlanApproval: true,
    deliverable: "answer",
  });
  const scope = { projectId: project.id, taskId: task.id };
  await client.e2e.setTaskStatePreset.mutate({ ...scope, preset: "plan_authoring" });
  const plan = await client.e2e.injectPendingPlan.mutate({
    ...scope,
    content: `# Plan\n\nRead [the runbook](${revision.resultRef}).`,
  });
  await page.goto(`/api/go/task/${task.id}?planId=${plan.planId}`);
  const planDrawer = drawers.filter({ hasText: "the runbook" });
  await expect(planDrawer).toBeVisible({ timeout: UI_TIMEOUT });
  await planDrawer.getByRole("link", { name: "the runbook", exact: true }).click();
  await createAndOpenFromDrawer(page, "Plan origin.");
  await expect(page).not.toHaveURL(/planId=/);
  await expect(drawers).toHaveCount(0, { timeout: UI_TIMEOUT });

  // A Memory preview (its own drawer stack), then an exact ref inside it.
  const kind = await client.memory.createKind.mutate({
    projectId: project.id,
    name: "convention",
    description: "Drawer origin fixture kind",
  });
  if (!kind) throw new Error("failed to create a memory kind");
  const memory = await client.memory.create.mutate({
    projectId: project.id,
    kindId: kind.id,
    description: "Drawer origin memory",
    content: `Read [the runbook](${revision.resultRef}).`,
  });
  const host = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Memory host",
    kind: "general",
    body: `See [the note](memory://${String(memory.seq)}).`,
    rationale: "Link the memory fixture.",
  });
  await page.goto(`/api/go/task/${task.id}`);
  await page.goto(page.url().replace(/\/\d+$/, `/documents/doc_${String(host.seq)}`));
  await page
    .getByTestId("document-revision-body")
    .locator('a[href^="memory://"]')
    .click({ timeout: UI_TIMEOUT });
  const memoryDrawer = drawers.filter({ hasText: "Drawer origin memory" });
  await expect(memoryDrawer).toBeVisible({ timeout: UI_TIMEOUT });
  await memoryDrawer.getByRole("link", { name: "the runbook", exact: true }).click();
  await createAndOpenFromDrawer(page, "Memory origin.");
  await expect(drawers).toHaveCount(0, { timeout: UI_TIMEOUT });
});

test("Create & open closes the review drawer, settings and artifact viewer it started in; a slug rename keeps settings open", async ({
  page,
  request,
}) => {
  const { client, project, workflow, coordinator } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Overlay runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the overlay-origin fixture.",
  });
  const revision = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });
  const link = `Read [the runbook](${revision.resultRef}).`;
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `overlay-origin-${crypto.randomUUID().slice(0, 8)}`,
    title: "Overlay origin host",
    content: "Host",
    requirePlanApproval: false,
    deliverable: "answer",
  });
  await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: coordinator.id,
    wireName: "coordinator",
  });
  // A task-placed document: its sidebar row opens the revision review drawer.
  // Agent writes refuse a body that links a unc entity, so a person creates it.
  await client.document.create.mutate({
    projectId: project.id,
    placement: "task",
    taskId: task.id,
    title: "Review origin",
    kind: "general",
    body: `## Detail\n\n${link}`,
    rationale: "Seed the review-drawer origin.",
  });
  const artifact = await client.e2e.injectSeqArtifact.mutate({
    projectId: project.id,
    taskId: task.id,
    title: "Viewer origin",
    transcript: true,
    markdown: `# Viewer origin\n\n${link}`,
  });
  const kind = await client.memory.createKind.mutate({
    projectId: project.id,
    name: "convention",
    description: "Overlay origin fixture kind",
  });
  if (!kind) throw new Error("failed to create a memory kind");
  await client.memory.create.mutate({
    projectId: project.id,
    kindId: kind.id,
    description: "Settings origin memory",
    content: link,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  const overlays = page.locator('[data-slot="drawer-content"], [data-slot="dialog-content"]');
  const host = `/api/go/task/${task.id}`;

  // The task sidebar's review drawer.
  await page.goto(host);
  await page.locator('[data-testid^="sidebar-document-"]').first().click({ timeout: UI_TIMEOUT });
  const review = page.getByTestId("document-diff-new-body");
  await expect(review).toBeVisible({ timeout: UI_TIMEOUT });
  await review.getByRole("link", { name: "the runbook", exact: true }).click();
  await createAndOpenFromDrawer(page, "Review origin.");
  await expect(overlays).toHaveCount(0, { timeout: UI_TIMEOUT });

  // The transcript chip's app-wide artifact viewer.
  await page.goto(host);
  await page
    .getByTestId(`transcript-artifact-${artifact.artifactId}`)
    .click({ timeout: UI_TIMEOUT });
  const viewer = page.locator('[data-slot="dialog-content"]').filter({ hasText: "Viewer origin" });
  await expect(viewer).toBeVisible({ timeout: UI_TIMEOUT });
  await viewer.getByRole("link", { name: "the runbook", exact: true }).click();
  await createAndOpenFromDrawer(page, "Viewer origin.");
  await expect(overlays).toHaveCount(0, { timeout: UI_TIMEOUT });

  // The memory editor in project settings.
  await page.goto(host);
  await openProjectSettings(page, project.id, "memories");
  await page.getByTestId("settings-memory-row").first().click();
  await page
    .getByTestId("settings-memory-edit-dialog")
    .getByRole("link", { name: "the runbook", exact: true })
    .click();
  await createAndOpenFromDrawer(page, "Settings origin.");
  await expect(overlays).toHaveCount(0, { timeout: UI_TIMEOUT });

  // A slug rename replaces the URL with the same page: settings stay open.
  await openProjectSettings(page, project.id);
  const renamed = `renamed-${crypto.randomUUID().slice(0, 8)}`;
  const slug = page.getByRole("textbox", { name: "Project slug", exact: true });
  await slug.fill(renamed);
  await slug.press("Enter");
  await page.getByTestId("project-slug-rename-confirm").click();
  await expect(page).toHaveURL(new RegExp(`/${renamed}/`), { timeout: UI_TIMEOUT });
  await expect(page.getByTestId("settings-modal-tab-general")).toBeVisible();
});

test("the first general-note input pins its revision; Clear preserves the note; a note alone creates a task", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Note-only runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the general-note fixture.",
  });
  const commented = await client.document.get.query({
    projectId: project.id,
    documentId: created.id,
  });
  await page.goto(
    `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(created.seq)}`,
  );
  const note = page.getByRole("textbox", { name: "General comment", exact: true });
  await expect(note).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(page.getByTestId("document-comments-create-task")).toBeDisabled();
  await note.fill("Name the accountable team.");
  await client.document.update.mutate({
    projectId: project.id,
    documentId: created.id,
    version: commented.version,
    title: commented.title,
    kind: commented.kind,
    body: `${commented.body}\n\nA later live revision.`,
    rationale: "Write while the first general note is open.",
  });
  await expect(page.getByText("Historical revision", { exact: true })).toBeVisible({
    timeout: UI_TIMEOUT,
  });
  await expect(page.getByTestId("document-revision-body")).not.toContainText(
    "A later live revision.",
  );
  await expect(note).toContainText("Name the accountable team.");
  await commentOnParagraph(page, page, "An anchor to clear.");
  await page.getByRole("button", { name: "1 comment", exact: true }).click();
  await page.getByRole("button", { name: "Clear all comments", exact: true }).click();
  // With no comments left the list chevron (and its open list) goes away.
  await expect(page.getByTestId("comment-list-trigger")).toHaveCount(0);
  await expect(note).toContainText("Name the accountable team.");
  const create = page.getByTestId("document-comments-create-task");
  await expect(create).toHaveText("Create task");
  await expect(create).toBeEnabled();
  await create.click();
  const dialog = page.getByTestId("document-comments-task-dialog");
  const brief = dialog.locator(".ProseMirror");
  await expect(brief).toContainText("General: Name the accountable team.");
  await expect(brief).not.toContainText("An anchor to clear.");
  await expect(brief.locator("p").first()).toHaveText("");
  await page.keyboard.type("Assign the runbook owner");
  await dialog.getByRole("button", { name: "Create & open" }).click();
  await page.waitForURL(/\/[^/]+\/[^/]+\/\d+$/, { timeout: UI_TIMEOUT });
  const number = Number(/\/(\d+)$/.exec(page.url())?.[1] ?? "");
  const taskId = (await client.task.list.query({ projectId: project.id })).find(
    (task) => task.number === number,
  )?.id;
  if (!taskId) throw new Error("created task not found");
  const task = await client.task.get.query({ projectId: project.id, id: taskId });
  expect(`${task?.brief ?? ""}${task?.content ?? ""}`).toContain(
    "General: Name the accountable team.",
  );
  const attached = await client.document.list.query({
    projectId: project.id,
    taskId,
    actingTaskId: taskId,
  });
  expect(
    attached.items.find((item) => item.id === created.id)?.attachment?.consumedRevisionId,
  ).toBe(commented.revision.id);
});

test("the Send-with shortcut opens Create task from the document and its general note, never past an open comment", async ({
  page,
  request,
}) => {
  const { seed, client, project, projectSlug } = await seedProject(page, request);
  const created = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: "Shortcut runbook",
    kind: "general",
    body: `## Keys\n\n${SELECTABLE}`,
    rationale: "Create the shortcut fixture.",
  });
  const documentUrl = `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(created.seq)}`;
  await page.goto(documentUrl);
  const dialog = page.getByTestId("document-comments-task-dialog");
  const closeDialog = async () => {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  const note = page.getByRole("textbox", { name: "General comment", exact: true });
  await expect(note).toBeVisible({ timeout: UI_TIMEOUT });

  // Enter (the default) sends a note typed a moment ago, before it settles.
  await note.fill("Name the accountable team.");
  await note.press("Enter");
  await expect(dialog.locator(".ProseMirror")).toContainText("General: Name the accountable team.");
  await closeDialog();

  // Alt+Enter starts a line instead.
  await note.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Alt+Enter");
  await page.keyboard.type("Then the backup owner.");
  await expect(note.locator("p")).toHaveCount(2);
  await expect(dialog).toHaveCount(0);

  // On the document, Cmd/Ctrl+Enter opens it too, carrying the comments.
  await commentOnParagraph(page, page, "Which ledger?");
  await expect(page.getByTestId("document-revision-view")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(dialog.locator(".ProseMirror")).toContainText("Which ledger?");
  await closeDialog();

  // An open comment holds the shortcut, even with focus off its editor.
  await page.locator("[data-comment-rail-pin]").click();
  const card = page.getByTestId("anchored-comment-popover");
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: "Save", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(card).toHaveCount(1);
  await expect(dialog).toHaveCount(0);
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card).toHaveCount(0);

  // With Send with = Cmd/Ctrl+Enter, Enter starts a line in the note.
  await client.user.updateUiPrefs.mutate({ submitShortcut: "mod-enter" });
  await page.goto(documentUrl);
  await expect(note).toBeVisible({ timeout: UI_TIMEOUT });
  await note.fill("Keep the rotation log.");
  await note.press("Enter");
  await expect(note.locator("p")).toHaveCount(2);
  await expect(dialog).toHaveCount(0);
  await note.press("ControlOrMeta+Enter");
  await expect(dialog.locator(".ProseMirror")).toContainText("General: Keep the rotation log.");
});
